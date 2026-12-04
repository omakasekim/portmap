import { describe, expect, it } from 'vitest';
import { maskSecretValue, parseDockerCompose, parseEnvContent } from '../src/core/envParser.ts';
import {
  buildDemoPreset,
  buildDemoTopology,
  exportSanitizedEnvExample,
  suggestNextFreePort,
} from '../src/core/scanner.ts';

describe('portmap .env masking & topology inference', () => {
  it('masks secrets and URL credentials while preserving referenced localhost ports', () => {
    const entries = parseEnvContent(
      [
        'DATABASE_URL=postgres://admin:topsecret@localhost:5432/prod',
        'API_SECRET_KEY=sk_live_1234567890abcdef',
        'REDIS_URL=redis://127.0.0.1:6379',
      ].join('\n'),
      'api/.env',
      'api',
    );

    const db = entries.find((e) => e.key === 'DATABASE_URL')!;
    expect(db.isSecret).toBe(true);
    expect(db.maskedValue).not.toContain('topsecret');
    expect(db.referencedPorts).toContain(5432);

    const secret = entries.find((e) => e.key === 'API_SECRET_KEY')!;
    expect(secret.isSecret).toBe(true);
    expect(secret.maskedValue).toContain('••••••');
    expect(maskSecretValue('SHORT_TOKEN', 'abc').masked).toBe('••••••');
  });

  it('parses docker-compose services, ports, and environment references', () => {
    const services = parseDockerCompose(
      `services:
  web:
    ports:
      - "3000:3000"
    environment:
      - API_URL=http://localhost:8080
  db:
    ports:
      - "5432:5432"`,
      'docker-compose.yml',
    );
    expect(services).toHaveLength(2);
    expect(services[0].ports).toEqual([3000]);
    expect(services[0].envVars[0].referencedPorts).toEqual([8080]);
  });

  it('builds demo topology with port conflicts and red dead .env targets', () => {
    const snap = buildDemoTopology();
    expect(snap.conflicts.some((c) => c.port === 8080)).toBe(true);
    expect(snap.deadTargets).toContain(6379);
    expect(snap.edges.some((e) => e.dead && e.targetPort === 6379)).toBe(true);
  });

  it('provides AI RAG and Payments demo presets plus free-port suggestion & .env.example export', () => {
    const rag = buildDemoPreset('ai-rag');
    expect(rag.nodes.some((n) => n.port === 11434)).toBe(true);
    expect(rag.deadTargets).toContain(6379);

    const pay = buildDemoPreset('payments');
    expect(pay.conflicts.some((c) => c.port === 4000)).toBe(true);

    expect(suggestNextFreePort([8080, 8081], 8080)).toBe(8082);
    const exported = exportSanitizedEnvExample(rag.envVars);
    expect(exported).toContain('<REDACTED_SECRET>');
    expect(exported).not.toContain('sk-proj-998811223344aabbccdd');
  });
});

describe('portmap parser edge cases', () => {
  it('strips inline comments from unquoted .env values so ports are still detected', () => {
    const entries = parseEnvContent(
      ['PORT=3000 # web server', 'API_URL="http://localhost:8080/#/hash" # quoted value keeps its #', 'COLOR=#fff'].join('\n'),
      '.env',
      'web',
    );
    const port = entries.find((e) => e.key === 'PORT')!;
    expect(port.maskedValue).toBe('3000');
    expect(port.referencedPorts).toEqual([3000]);
    expect(entries.find((e) => e.key === 'API_URL')!.maskedValue).toBe('http://localhost:8080/#/hash');
    expect(entries.find((e) => e.key === 'COLOR')!.maskedValue).toBe('#fff');
  });

  it('masks *_KEY variables such as OPENAI_KEY and ENCRYPTION_KEY', () => {
    expect(maskSecretValue('OPENAI_KEY', 'sk-proj-abcdefghijklmnop').isSecret).toBe(true);
    expect(maskSecretValue('ENCRYPTION_KEY', 'b64:Zm9vYmFyYmF6cXV4').masked).not.toContain('Zm9vYmFy');
    expect(maskSecretValue('KEYBOARD_LAYOUT', 'us').isSecret).toBe(false);
  });

  it('reads long-form depends_on maps and long-syntax published ports in docker-compose', () => {
    const services = parseDockerCompose(
      [
        'services:',
        '  api:',
        '    ports:',
        '      - target: 8080',
        '        published: "18080"',
        '        protocol: tcp',
        '      - "9229:9229"',
        '    depends_on:',
        '      db:',
        '        condition: service_healthy',
        '      cache:',
        '        condition: service_started',
        '  db:',
        '    image: postgres:16',
      ].join('\n'),
      'docker-compose.yml',
    );
    const api = services.find((s) => s.name === 'api')!;
    expect(api.ports).toEqual([18080, 9229]);
    expect(api.dependsOn).toEqual(['db', 'cache']);
  });
});
