// Safety boundaries that must hold without a running stack: destructive
// database operations refuse non-local targets, production configuration
// validates before anything starts, and both nginx environments consume the
// same proxy fragment.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { globSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  developmentComposeArguments,
  developmentComposeEnvironment,
  deriveDevProfile,
  parseDevOptions,
  parsingGpuComposeArguments,
  productionComposeArguments,
  renderNginxLocations,
  validateProductionEnvironment,
} from '../scripts/free.mjs'
import { ROOT } from './helpers.mjs'

function resetDatabase(databaseUrl) {
  return spawnSync(
    process.execPath,
    [
      resolve(ROOT, 'packages/db/node_modules/tsx/dist/cli.mjs'),
      resolve(ROOT, 'packages/db/src/reset-database.ts'),
    ],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
}

function renderDevelopmentCompose(profile, entraEnvironment = null, environment = process.env, gpuArguments = []) {
  const launchArguments = developmentComposeArguments(profile, gpuArguments)
  const result = spawnSync(
    'docker',
    [
      ...launchArguments.slice(0, launchArguments.indexOf('up')),
      'config',
      '--format',
      'json',
    ],
    {
      cwd: ROOT,
      env: developmentComposeEnvironment(
        profile,
        environment,
        Buffer.alloc(32, 8).toString('base64'),
        entraEnvironment,
      ),
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function renderProductionCompose(environment, gpuArguments = []) {
  const composeEnvironment = { ...process.env, ...environment, COMPOSE_DISABLE_ENV_FILE: '1' }
  const launchArguments = productionComposeArguments(composeEnvironment, gpuArguments)
  const result = spawnSync('docker', [
    ...launchArguments.slice(0, launchArguments.indexOf('up')),
    'config', '--format', 'json',
  ], {
    cwd: ROOT,
    env: composeEnvironment,
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('db safety: reset refuses a remote database target', () => {
  const result = resetDatabase(
    'postgresql://postgres:secret@db.production.example.com:5432/free',
  )
  assert.notEqual(result.status, 0)
  assert.match(
    result.stderr + result.stdout,
    /Destructive database operations require/,
  )
})

test('db safety: reset refuses a local database that is not the dev database', () => {
  const result = resetDatabase('postgresql://postgres:postgres@127.0.0.1:5432/researchdata')
  assert.notEqual(result.status, 0)
  assert.match(
    result.stderr + result.stdout,
    /Destructive database operations require/,
  )
})

test('db safety: reset refuses the Compose database hostname', () => {
  const result = resetDatabase(
    'postgresql://postgres:postgres@db:5432/free',
  )

  assert.notEqual(result.status, 0)
  assert.match(
    result.stderr + result.stdout,
    /Destructive database operations require/,
  )
})

const completeProductionEnvironment = (certificatePath) => ({
  STUDIO_ORIGIN: 'https://free.example.org',
  STUDIO_BASE_PATH: '/free',
  FREE_SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
  FREE_POSTGRES_PASSWORD: 'a'.repeat(64),
  FREE_KEI_POSTGRES_PASSWORD: 'd'.repeat(64),
  FREE_STUDIO_POSTGRES_PASSWORD: 'e'.repeat(64),
  FREE_KEI_QUEUE_POSTGRES_PASSWORD: 'f'.repeat(64),
  FREE_ENTRA_TENANT_ID: '11111111-2222-4333-8444-555555555555',
  FREE_ENTRA_CLIENT_ID: '66666666-7777-4888-9999-aaaaaaaaaaaa',
  FREE_ENTRA_CLIENT_CERT_THUMBPRINT: 'b'.repeat(64),
  FREE_ENTRA_CLIENT_CERT_PATH: certificatePath,
})

test('production: a complete Entra deployment environment validates', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'free-prod-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const certificate = join(directory, 'client.pem')
  writeFileSync(certificate, 'not-a-real-key')
  assert.deepEqual(
    validateProductionEnvironment(completeProductionEnvironment(certificate)),
    [],
  )
})

test('production: missing or weak values are rejected before startup', () => {
  const errors = validateProductionEnvironment({
    STUDIO_ORIGIN: 'http://insecure.example.org',
    STUDIO_BASE_PATH: '/free',
    FREE_SESSION_SECRET: 'short',
    FREE_POSTGRES_PASSWORD: 'password',
  })
  assert.ok(errors.some((error) => error.includes('STUDIO_ORIGIN')))
  assert.ok(errors.some((error) => error.includes('FREE_SESSION_SECRET')))
  assert.ok(errors.some((error) => error.includes('FREE_POSTGRES_PASSWORD')))
  assert.ok(errors.some((error) => error.includes('FREE_STUDIO_POSTGRES_PASSWORD')))
  assert.ok(errors.some((error) => error.includes('FREE_ENTRA_TENANT_ID')))
})

for (const gpu of [false, true]) test(`production: compose renders with GPU access ${gpu ? 'enabled' : 'disabled'}`, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'free-prod-compose-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const certificate = join(directory, 'client.pem')
  writeFileSync(certificate, 'not-a-real-key')
  const result = spawnSync(
    'docker',
    ['compose', '-f', 'compose.yaml', '-f', 'compose.prod.yaml',
      ...(gpu ? ['-f', 'compose.gpu.yaml'] : []), 'config', '--format', 'json'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ...completeProductionEnvironment(certificate),
        COMPOSE_DISABLE_ENV_FILE: '1',
        FREE_GPU: 'auto',
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  assert.equal(result.status, 0, result.stderr)
  const config = JSON.parse(result.stdout)
  assertOwnedParsingTopology(config, gpu)
  assert.equal(new URL(config.services.parsing_worker.environment.KEI_SYSTEM_DATABASE_URL).password, 'd'.repeat(64))
  const queue = new URL(config.services.studio.environment.FREE_KEI_QUEUE_DATABASE_URL)
  assert.equal(queue.username, 'free_kei_queue')
  assert.equal(queue.password, 'f'.repeat(64))
  // Production keeps its host-managed nginx and has no mock identity provider.
  assert.equal(config.services.nginx, undefined)
  assert.equal(config.services['mock-oidc'], undefined)

})

function assertPhoenixTracing(config, capture) {
  const phoenix = config.services.phoenix
  assert.equal(phoenix.image, 'arizephoenix/phoenix:version-20.16.0')
  assert.equal(phoenix.restart, 'unless-stopped')
  assert.equal(phoenix.profiles, undefined, 'tracing must not require an optional profile')
  assert.deepEqual(phoenix.ports.map(({ host_ip, published, target }) => [host_ip, String(published), target]), [
    ['127.0.0.1', '6006', 6006],
  ])
  assert.equal(phoenix.environment.PHOENIX_WORKING_DIR, '/mnt/data')
  assert.ok(phoenix.volumes.some(({ source, target }) => source === 'phoenix-data' && target === '/mnt/data'))
  assert.ok(config.volumes['phoenix-data'].name.endsWith('_phoenix-data'))
  assert.deepEqual(Object.keys(phoenix.networks), ['app'])
  for (const name of ['studio', 'parsing_worker']) {
    assert.equal(config.services[name].environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://phoenix:6006/v1/traces')
    assert.equal(config.services[name].environment.FREE_TRACE_CAPTURE, capture)
  }
  for (const service of Object.values(config.services))
    assert.equal(service.depends_on?.phoenix, undefined, 'collector availability cannot gate another service')
  assert.equal(config.services.parsing_service.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined)
}

for (const nginx of ['host', 'container']) {
  for (const gpu of [false, true]) {
    for (const capture of ['', 'prompts,responses']) {
      test(`production tracing: ${nginx} nginx, GPU ${gpu}, capture ${capture || 'off'}`, (t) => {
        const directory = mkdtempSync(join(tmpdir(), 'free-prod-tracing-'))
        t.after(() => rmSync(directory, { recursive: true, force: true }))
        const certificate = join(directory, 'client.pem')
        writeFileSync(certificate, 'not-a-real-key')
        const config = renderProductionCompose({
          ...completeProductionEnvironment(certificate),
          FREE_NGINX: nginx,
          FREE_TLS_CERT_PATH: certificate,
          FREE_TLS_KEY_PATH: certificate,
          FREE_TRACE_CAPTURE: capture,
        }, gpu ? ['-f', 'compose.gpu.yaml'] : [])
        assertPhoenixTracing(config, capture)
        assertOwnedParsingTopology(config, gpu)
        assert.equal(config.services['mock-oidc'], undefined)
        assert.equal(config.services.studio.environment.NODE_ENV, 'production')
        assert.equal(config.services.studio.environment.FREE_ENTRA_MOCK_ISSUER, undefined)
        assert.equal(Boolean(config.services.nginx), nginx === 'container')
        assert.equal(config.services.studio.environment.FREE_STUDIO_PROXY_ADDRESS,
          nginx === 'container' ? '172.30.0.10' : '172.30.0.1')
      })
    }
  }
}

// Both PDF reading and verification send a text block and up to four image_url blocks
// directly to the private instruction server. Overlay commands replace the entire list.
function assertPageImageExtraction(services) {
  const { command, environment, ports } = services.extraction_model
  const flag = name => {
    assert.equal(command.filter(value => value === name).length, 1, name)
    return command[command.indexOf(name) + 1]
  }
  assert.equal(ports, undefined)
  assert.equal(command.includes('--language-model-only'), false)
  assert.deepEqual(JSON.parse(flag('--limit-mm-per-prompt')), { image: 4, video: 0 })
  assert.equal(flag('--chat-template-content-format'), 'openai')
  assert.equal(environment.VLLM_USE_RUST_FRONTEND ?? '0', '0')
  for (const name of ['parsing_service', 'parsing_worker']) {
    assert.equal(services[name].environment.KEI_EXTRACT_MODEL, command[0], name)
    assert.equal(services[name].environment.KEI_EXTRACT_URL, 'http://extraction_model:8000/v1/chat/completions', name)
  }
  assert.equal(services.parsing_worker.depends_on.extraction_model.condition, 'service_healthy')
}

test('production: the NVFP4 overlay replaces the instruction model and runs fewer calls at once', () => {
  const config = renderProductionCompose(completeProductionEnvironment('/tmp/free-test-client.pem'),
    ['-f', 'compose.gpu.yaml', '-f', 'compose.nvfp4.yaml'])
  assertOwnedParsingTopology(config, true, { chunks: '3' })
  const command = config.services.extraction_model.command
  assert.equal(command[0], 'nvidia/Qwen3.8-27B-NVFP4')
  assert.equal(command[command.indexOf('--kv-cache-memory-bytes') + 1], '8G')
  assert.equal(command[command.indexOf('--max-num-seqs') + 1], '4')
  assert.equal(config.services.parsing_service.environment.KEI_EXTRACT_MODEL, command[0])
  const evaluation = renderProductionCompose({ ...completeProductionEnvironment('/tmp/free-test-client.pem'), FREE_DEVELOPER_EVAL: '1' },
    ['-f', 'compose.gpu.yaml', '-f', 'compose.nvfp4.yaml'])
  assert.equal(evaluation.services.eval_watcher.environment.KEI_EXTRACT_MODEL, command[0])
})

test('production: the Qwen4 overlay replaces the instruction model, its image and its parsers', () => {
  const overlays = ['-f', 'compose.gpu.yaml', '-f', 'compose.qwen4.yaml']
  const config = renderProductionCompose(completeProductionEnvironment('/tmp/free-test-client.pem'), overlays)
  const image = 'vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286'
  assertOwnedParsingTopology(config, true, { instructImage: image, remoteCode: true, toolParser: 'qwen4' })
  const server = config.services.extraction_model
  const command = server.command
  const flag = (name) => command[command.indexOf(name) + 1]
  assert.equal(command[0], 'Qwen/Qwen4-35B-A3B-FP8')
  assert.equal(flag('--revision'), '4d35041fcd017a5608bd83bb65388757919d029c')
  assert.equal(flag('--reasoning-parser'), 'qwen4')
  assert.equal(flag('--max-num-seqs'), '2')
  assert.deepEqual(JSON.parse(flag('--default-chat-template-kwargs')), { enable_thinking: false })
  assert.equal(JSON.parse(flag('--speculative-config')).method, 'mtp')
  assert.equal(server.environment.VLLM_USE_RUST_FRONTEND, '0')
  // The overlay keeps the GPU overlay's cache volume and no host path.
  assert.deepEqual(server.volumes.map(({ type, source, target }) => [type, source, target]),
    [['volume', 'parsing-models', '/models']])
  assert.equal(command.includes('--scheduling-policy'), false)
  assert.equal(config.services.parsing_worker.environment.KEI_PRIORITY_URLS,
    'http://nuextract_model:8000/v1/chat/completions')
  assert.equal(config.services.parsing_service.environment.KEI_EXTRACT_MODEL, command[0])
  const evaluation = renderProductionCompose({ ...completeProductionEnvironment('/tmp/free-test-client.pem'), FREE_DEVELOPER_EVAL: '1' },
    overlays)
  assert.equal(evaluation.services.eval_watcher.environment.KEI_EXTRACT_MODEL, command[0])
})

for (const [profile, memory] of [['ordinary', '0.62'], ['benchmark', '0.66']]) {
  test(`production: Spark ${profile} serves eight Qwen4 sequences without NuExtract`, () => {
    const cert = '/tmp/free-test-client.pem'
    const overlays = ['-f', 'compose.gpu.yaml', '-f', 'compose.qwen4.yaml', '-f', `compose.spark-${profile}.yaml`]
    const config = renderProductionCompose(completeProductionEnvironment(cert), overlays)
    const services = config.services
    const image = 'vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286'
    const server = services.extraction_model
    const command = server.command
    const flag = (name) => command[command.indexOf(name) + 1]
    assert.equal(server.image, image)
    assertPageImageExtraction(services)
    assert.equal(command[0], 'Qwen/Qwen4-35B-A3B-FP8')
    assert.equal(flag('--revision'), '4d35041fcd017a5608bd83bb65388757919d029c')
    assert.equal(flag('--max-model-len'), '32768')
    assert.equal(flag('--max-num-seqs'), '8')
    assert.equal(flag('--gpu-memory-utilization'), memory)
    assert.equal(flag('--attention-config.indexer_kv_dtype'), 'fp8')
    assert.equal(flag('--kv-cache-dtype'), 'fp8')
    assert.equal(flag('--tool-call-parser'), 'qwen4')
    assert.equal(flag('--reasoning-parser'), 'qwen4')
    assert.equal(command.includes('--trust-remote-code'), true)
    assert.equal(command.includes('--enable-prefix-caching'), true)
    assert.equal(command.includes('--disable-flashinfer-autotune'), true)
    assert.equal(command.includes('--enable-auto-tool-choice'), true)
    assert.deepEqual(JSON.parse(flag('--default-chat-template-kwargs')), { enable_thinking: false })
    assert.deepEqual(JSON.parse(flag('--speculative-config')), {
      method: 'mtp',
      num_speculative_tokens: 3,
      index_share_for_mtp_iteration: true,
    })
    assert.equal(services.nuextract_model.scale ?? services.nuextract_model.deploy?.replicas, 0)
    for (const service of Object.values(services)) {
      assert.equal(service.depends_on?.nuextract_model, undefined)
    }
    for (const name of ['parsing_service', 'parsing_worker']) {
      assert.equal(services[name].environment.KEI_NUEXTRACT_MODEL, '')
    }
    assert.equal(server.depends_on.ocr_model.condition, 'service_healthy')
    assert.equal(services.studio.depends_on.db.condition, 'service_healthy')
    assert.equal(services.studio.depends_on.parsing_service.condition, 'service_healthy')
    assert.equal(services.studio.depends_on.extraction_model.condition, 'service_healthy')
    assert.equal(services.parsing_worker.environment.KEI_NUEXTRACT_URL, '')
    assert.equal(services.parsing_worker.environment.KEI_PRIORITY_URLS, '')
    assert.equal(services.parsing_worker.environment.KEI_CATALOG_CHUNKS, '8')
    assert.equal(services.parsing_worker.environment.KEI_MAX_INFLIGHT_TOKENS, '131072')
    assert.equal(services.parsing_worker.environment.KEI_MAX_ENDPOINT_INFLIGHT, '8')
    assert.equal(services.parsing_worker.environment.KEI_OCR_PREFETCH, '1')
    assert.equal(services.parsing_service.environment.KEI_NUEXTRACT_URL, '')
    assert.equal(services.parsing_service.environment.KEI_OCR_PREFETCH, '1')
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_NUEXTRACT_URL, '')
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_INSTRUCT_MODEL, 'Qwen/Qwen4-35B-A3B-FP8')
    assert.equal(services.gliformer_model, undefined)
    // No DB/admin/secret credential leaks into parsing API or model servers.
    assert.deepEqual(Object.keys(services.parsing_service.environment).filter((name) => /DATABASE|POSTGRES/.test(name)), [])
    for (const name of ['parsing_service', 'extraction_model', 'ocr_model', 'nuextract_model']) {
      assert.equal(services[name].environment?.FREE_ADMIN_DATABASE_URL, undefined, name)
      assert.equal(services[name].environment?.FREE_KEI_POSTGRES_PASSWORD, undefined, name)
      assert.equal(services[name].environment?.FREE_KEI_QUEUE_DATABASE_URL, undefined, name)
      assert.ok(Object.values(services[name].environment ?? {}).every((value) => !String(value).includes('a'.repeat(64))), name)
    }
  })
}

test('Spark switch checks the active profile and propagates command and restore failures', {
  skip: process.platform === 'win32',
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'spark-switch-'))
  try {
    // Keep every Compose action inside the fixture, including the EXIT trap.
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
set -eu
if [[ $1 == inspect ]]; then
  case $3 in
    *config-hash*) echo "$4" ;;
    *) echo healthy ;;
  esac
  exit 0
fi
shift
while [[ $1 == -f ]]; do profile=$2; shift 2; done
case "$1" in
  config) if [[ $2 == --hash ]]; then echo "$3 $3"; fi ;;
  ps) if [[ $3 == --status ]]; then echo "$NU"; else echo "$3"; fi ;;
  exec) echo "$ACTIVE" ;;
  up)
    [[ "$*" == "up -d --no-deps --no-build --wait --wait-timeout 600 extraction_model" ]]
    echo "$profile" >> "$TRACE"
    if [[ $profile == *ordinary* && $FAIL_RESTORE == 1 ]]; then exit 1; fi ;;
  *) exit 20 ;;
esac
`, { mode: 0o755 })
    const trace = join(dir, 'trace')
    function run(command, options = {}) {
      writeFileSync(trace, '')
      const result = spawnSync('bash', ['scripts/spark-benchmark.sh', '--', 'bash', '-c', command], {
        cwd: ROOT, encoding: 'utf8', timeout: 15_000,
        env: { PATH: `${dir}:${process.env.PATH}`, TRACE: trace, ACTIVE: '0', NU: '', FAIL_RESTORE: '0', ...options },
      })
      return [result.status, readFileSync(trace, 'utf8').trim()]
    }
    const cycle = 'compose.spark-benchmark.yaml\ncompose.spark-ordinary.yaml'
    assert.deepEqual(run('exit 0'), [0, cycle])
    assert.deepEqual(run('exit 7'), [7, cycle])
    assert.deepEqual(run('kill -TERM "$PPID"'), [143, cycle])
    assert.deepEqual(run('exit 0', { FAIL_RESTORE: '1' }), [1, cycle])
    assert.deepEqual(run('exit 0', { ACTIVE: '1' }), [1, ''])
    assert.deepEqual(run('exit 0', { NU: 'running' }), [1, ''])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Granite Docling v2 changes only OCR alongside the default or the Pi instruction server', () => {
  const environment = {
    ...completeProductionEnvironment('/tmp/free-test-client.pem'), OCR_MAX_NUM_SEQS: '3', KEI_OCR_REVISION: '',
  }
  for (const instruction of [[], ['-f', 'compose.qwen4.yaml']]) {
    const base = ['-f', 'compose.gpu.yaml', ...instruction]
    const before = renderProductionCompose(environment, base).services
    const after = renderProductionCompose(environment, [...base, '-f', 'compose.granite-docling.yaml']).services
    for (const name of ['extraction_model', 'nuextract_model']) assert.deepEqual(after[name], before[name])
    const { command, image } = after.ocr_model
    assert.deepEqual(after.ocr_model, { ...before.ocr_model, command, image })
    assert.equal(image, 'vllm/vllm-openai:v0.35.0@sha256:626d4b152473e627bf5e90e91e4e37a654e9e3701c27926e89acec55a6cc3c56')
    const flag = name => command[command.indexOf(name) + 1]
    assert.equal(command[0], 'ibm-granite/granite-docling-v2-2b')
    assert.equal(flag('--revision'), '1188de9c73d1944d15bbd03ea8691fffe9d1ac09')
    assert.equal(flag('--model-impl'), 'transformers')
    assert.equal(flag('--max-model-len'), '32768')
    assert.equal(flag('--max-num-batched-tokens'), '16384')
    assert.equal(flag('--max-num-seqs'), '3')
    assert.deepEqual(JSON.parse(flag('--limit-mm-per-prompt')), { image: 1 })
    assert.equal(command.includes('--trust-remote-code'), false)
    assert.equal(command.includes('--speculative-config'), false)
    for (const name of ['parsing_service', 'parsing_worker']) {
      assert.deepEqual(after[name].environment, {
        ...before[name].environment,
        KEI_OCR_MODEL: 'granite_docling_v2_2b',
        KEI_OCR_REVISION: 'granite-docling-v2-2b-1188de9c73d1-vllm-0.35.0-626d4b152473',
      })
    }
    assert.deepEqual(after.studio.environment, { ...before.studio.environment, FREE_PARSING_OCR_PARALLEL: '1' })
  }
})

test('the development launcher pairs Granite OCR with the operator’s revision in both parsing processes', () => {
  const profile = deriveDevProfile(parseDevOptions([]), {})
  const environment = {
    ...process.env, FREE_GPU: 'required', KEI_EXTRACT_PROVIDER: '', KEI_OCR_MODEL: 'granite_docling_v2_2b',
    KEI_OCR_REVISION: 'granite-test-runtime', FREE_SCAN_MARKS: '0',
  }
  const gpu = parsingGpuComposeArguments(environment, () => ({ status: 0, stdout: 'GPU 0: NVIDIA' }))
  const { services } = renderDevelopmentCompose(profile, null, environment, gpu)
  assert.equal(services.ocr_model.command[0], 'ibm-granite/granite-docling-v2-2b')
  for (const name of ['parsing_service', 'parsing_worker']) {
    assert.equal(services[name].environment.KEI_OCR_MODEL, environment.KEI_OCR_MODEL)
    assert.equal(services[name].environment.KEI_OCR_REVISION, environment.KEI_OCR_REVISION)
    assert.equal(services[name].environment.FREE_SCAN_MARKS, '0')
  }
})

test('production tracing: enabled by default with content capture off', () => {
  const config = renderProductionCompose({
    ...completeProductionEnvironment('/tmp/free-test-client.pem'),
    FREE_TRACE_CAPTURE: '',
  })
  assertPhoenixTracing(config, '')
})

test('development tracing: enabled by default with optional LLM input and output capture', () => {
  const profile = deriveDevProfile(parseDevOptions([]), {})
  const config = renderDevelopmentCompose(profile, null, {
    ...process.env,
    FREE_TRACE_CAPTURE: 'prompts,responses',
  })
  assertPhoenixTracing(config, 'prompts,responses')
  assert.equal(config.services.studio.environment.NODE_ENV, 'development')
  assert.ok(config.services['mock-oidc'])
})

test('development never renders as the production project, and a second stack moves its host-wide resources', () => {
  const { COMPOSE_PROJECT_NAME: _, ...environment } = process.env
  const profile = deriveDevProfile(parseDevOptions([]), {})
  assert.equal(renderDevelopmentCompose(profile, null, environment).name, 'free-dev')
  assert.notEqual(renderProductionCompose(completeProductionEnvironment('/tmp/free-test-client.pem')).name, 'free-dev')

  const moved = { FREE_PHOENIX_PORT: '16006', FREE_PROXY_SUBNET_PREFIX: '172.31.252' }
  const development = renderDevelopmentCompose(profile, null, { ...environment, ...moved })
  for (const nginx of ['host', 'container']) {
    const production = renderProductionCompose({
      ...completeProductionEnvironment('/tmp/free-test-client.pem'), ...moved,
      FREE_NGINX: nginx, FREE_TLS_CERT_PATH: '/tmp/free-test-client.pem', FREE_TLS_KEY_PATH: '/tmp/free-test-client.pem',
    })
    assert.equal(production.services.studio.environment.FREE_STUDIO_PROXY_ADDRESS,
      nginx === 'container' ? '172.31.252.10' : '172.31.252.1')
    if (nginx === 'container') assert.equal(production.services.nginx.networks.proxy.ipv4_address, '172.31.252.10')
    for (const config of [development, production]) {
      assert.deepEqual(config.networks.proxy.ipam.config, [{ subnet: '172.31.252.0/24' }])
      assert.equal(String(config.services.phoenix.ports[0].published), '16006')
    }
  }
  assert.equal(development.services.studio.environment.FREE_STUDIO_PROXY_ADDRESS, '172.31.252.0/24')
})

test('a stack can use another stack\'s model servers, which share nothing else with it', () => {
  const profile = deriveDevProfile(parseDevOptions([]), {})
  const provider = renderDevelopmentCompose(profile, null, process.env,
    ['-f', 'compose.gpu.yaml', '-f', 'compose.provide-models.yaml'])
  const user = renderDevelopmentCompose(profile, null, process.env, parsingGpuComposeArguments({ FREE_GPU: 'shared' }))
  assertPageImageExtraction(provider.services)
  const onModels = (config) => Object.keys(config.services).filter((name) => 'models' in config.services[name].networks).sort()
  assert.deepEqual(onModels(provider), ['extraction_model', 'nuextract_model', 'ocr_model'])
  assert.deepEqual(onModels(user), ['parsing_service', 'parsing_worker', 'studio'])
  for (const { networks } of [provider, user]) assert.deepEqual([networks.models.name, networks.models.external], ['free-models', true])
  // The using stack runs no model server, and its clients reach the provider's exactly as compose.gpu.yaml's do.
  for (const name of onModels(provider)) assert.equal(user.services[name], undefined)
  for (const name of onModels(user))
    assert.deepEqual(user.services[name].environment, provider.services[name].environment)

  // In production the proxy network stays Studio's gateway, so its trusted proxy address holds.
  for (const nginx of ['host', 'container']) {
    const production = renderProductionCompose({
      ...completeProductionEnvironment('/tmp/free-test-client.pem'),
      FREE_NGINX: nginx, FREE_TLS_CERT_PATH: '/tmp/free-test-client.pem', FREE_TLS_KEY_PATH: '/tmp/free-test-client.pem',
    }, parsingGpuComposeArguments({ FREE_GPU: 'shared' }))
    assert.deepEqual(onModels(production), ['parsing_service', 'parsing_worker', 'studio'])
    assert.equal(production.services.studio.environment.FREE_STUDIO_PROXY_ADDRESS,
      nginx === 'container' ? '172.30.0.10' : '172.30.0.1')
    assert.equal(production.services.studio.networks.models?.gw_priority, undefined)
  }
})

// An instruction-server overlay may replace the instruction model's image, run its repository's code and parse its
// tool calls (compose.qwen4.yaml); the OCR and NuExtract servers keep the shared image and run no repository code.
function assertOwnedParsingTopology(config, gpu, { chunks, instructImage, remoteCode = false, toolParser } = {}) {
  const services = config.services
  assert.equal(services.studio.environment.KEI_EXP_URL, 'http://parsing_service:8001')
  // Host-run Model Connections still resolve from Studio, independently of parsing.
  assert.ok(services.studio.extra_hosts?.some((host) => /^host\.docker\.internal[:=]host-gateway$/.test(host)),
    `studio.extra_hosts: ${JSON.stringify(services.studio.extra_hosts)}`)
  // kei runs on DBOS in Studio's database: no job database, no migration service, no schema-checking entrypoint.
  for (const gone of ['parsing_db', 'parsing_migrate']) assert.equal(services[gone], undefined, gone)
  assert.equal(config.volumes['parsing-postgres'], undefined)
  assert.equal(services.studio.environment.KEI_EXP_MODEL, undefined, "kei's KEI_OCR_MODEL is the OCR default")
  // The parsing API reads files only: no database URL, password or dependency.
  const api = services.parsing_service
  assert.deepEqual(Object.keys(api.environment).filter((name) => /DATABASE|POSTGRES/.test(name)), [])
  assert.deepEqual(Object.entries(api.environment).filter(([, value]) => /postgres(ql)?:\/\//i.test(String(value ?? '')))
    .map(([name]) => name), [], 'no variable of the parsing API, whatever its name, holds a database URL')
  assert.equal(api.depends_on?.db, undefined)
  // kei's worker connects as the restricted kei role to database free; its schema is kei_dbos (M2's entrypoint).
  const kei = new URL(services.parsing_worker.environment.KEI_SYSTEM_DATABASE_URL)
  assert.deepEqual([kei.protocol, kei.username, kei.hostname, kei.port, kei.pathname],
    ['postgresql:', 'kei', 'db', '5432', '/free'])
  assert.ok(kei.password.length > 0)
  assert.deepEqual(services.parsing_worker.command, ['kei-worker', 'worker'])
  // Studio's entrypoint creates the role and schema, so the worker waits for Studio; Studio no longer waits for it.
  assert.equal(services.parsing_worker.depends_on.studio.condition, 'service_healthy')
  assert.equal(services.studio.depends_on.parsing_worker, undefined)
  for (const name of ['parsing_service', 'parsing_worker']) {
    const service = services[name]
    // Compose renders an unset entrypoint as null: the image's own entrypoint runs the command.
    assert.equal(service.entrypoint ?? null, null, name)
    assert.equal(service.environment.KEI_RUNS, '/app/runs')
    assert.equal(service.environment.KEI_SLOT, 'slot-1')
    assert.equal(service.environment.KEI_OCR_MODEL, 'surya', name)
    assert.ok(service.volumes.some(({ source, target }) => source === 'parsing-runs' && target === '/app/runs'))
    assert.equal(service.ports, undefined, 'the unauthenticated service stays private')
    assert.equal(service.deploy?.resources?.reservations?.devices, undefined)
  }
  assert.equal(services.parsing_service.environment.KEI_SYSTEM_DATABASE_URL, undefined)
  // Studio stages source PDFs that kei's worker reads: one volume, written by Studio, read-only for kei, absent from
  // the API (M4). Both processes name the same files by their path relative to the volume.
  const inbox = (service) => (service.volumes ?? []).find(({ source }) => source === 'source-inbox')
  assert.ok(config.volumes['source-inbox'])
  assert.equal(inbox(services.studio)?.target, services.studio.environment.FREE_SOURCE_INBOX)
  assert.notEqual(inbox(services.studio)?.read_only, true)
  assert.equal(inbox(services.parsing_worker)?.target, services.parsing_worker.environment.KEI_SOURCE_INBOX)
  assert.equal(inbox(services.parsing_worker)?.read_only, true)
  assert.equal(inbox(services.parsing_service), undefined)
  assert.equal(services.parsing_worker.restart, 'unless-stopped')
  assert.equal(services.studio.depends_on.parsing_service.condition, 'service_healthy')
  // Extraction is served by vLLM on the GPU overlay only; no Ollama server or pull job remains.
  assert.equal(services.extraction_model_init, undefined)
  assert.equal(services.studio.depends_on.extraction_model_init, undefined)
  assert.equal(config.volumes['extraction-models'], undefined)
  assert.equal(services.parsing_worker.environment.KEI_EXTRACT_URL, 'http://extraction_model:8000/v1/chat/completions')
  // NuExtract is registered only where its server runs; without it every extraction call goes to KEI_EXTRACT_URL.
  for (const name of ['parsing_service', 'parsing_worker'])
    assert.equal(services[name].environment.KEI_NUEXTRACT_URL,
      gpu ? 'http://nuextract_model:8000/v1/chat/completions' : undefined, name)
  const servers = ['ocr_model', 'nuextract_model', 'extraction_model']
  for (const name of servers) assert.equal(Boolean(services[name]), gpu, name)
  if (gpu) {
    assertPageImageExtraction(services)
    for (const name of servers) {
      const server = services[name]
      assert.equal(server.deploy.resources.reservations.devices[0].driver, 'nvidia', name)
      assert.deepEqual(server.entrypoint, ['vllm', 'serve'], name)
      assert.equal(server.restart, 'unless-stopped', name)
      assert.equal(server.ports, undefined, `${name} stays private`)
    }
    assert.equal(services.nuextract_model.image, services.ocr_model.image)
    assert.equal(services.extraction_model.image, instructImage ?? services.ocr_model.image)
    // Each server loads one immutable Hugging Face commit (vLLM loads the tokenizer and processor at the same one).
    // Only an instruction server that needs its repository's code runs it, bounded by that commit and its image digest.
    for (const name of servers) {
      const command = services[name].command
      assert.match(command[command.indexOf('--revision') + 1], /^[0-9a-f]{40}$/, name)
      assert.equal(command.includes('--trust-remote-code'), name === 'extraction_model' && remoteCode, name)
    }
    if (toolParser) {
      const command = services.extraction_model.command
      assert.ok(command.includes('--enable-auto-tool-choice'), 'extraction_model enables auto tool choice')
      assert.equal(command[command.indexOf('--tool-call-parser') + 1], toolParser)
    }
    // The worker asks for the model each server serves: vLLM's model id is the repo it was started with.
    assert.equal(services.nuextract_model.command[0], services.parsing_worker.environment.KEI_NUEXTRACT_MODEL)
    // Surya sends as many OCR requests at once as the OCR server runs; unset, it guesses 32 from a GPU table and a
    // book leaves 28 waiting in vLLM, ahead of any small document's requests.
    const ocrSeqs = services.ocr_model.command[services.ocr_model.command.indexOf('--max-num-seqs') + 1]
    for (const name of ['parsing_service', 'parsing_worker'])
      assert.equal(services[name].environment.SURYA_INFERENCE_PARALLEL, ocrSeqs, name)
    // One vLLM engine profiles the GPU's free memory at a time: OCR, then NuExtract, then the instruction model.
    assert.equal(services.nuextract_model.depends_on.ocr_model.condition, 'service_healthy')
    assert.equal(services.extraction_model.depends_on.nuextract_model.condition, 'service_healthy')
    assert.equal(services.parsing_worker.depends_on.ocr_model.condition, 'service_healthy')
    // The base overlay shares a per-role concurrency limit with historical NuExtract calls.
    // The NVFP4 overlay reduces it to match the instruction server's capacity.
    const nuSeqs = services.nuextract_model.command[services.nuextract_model.command.indexOf('--max-num-seqs') + 1]
    assert.equal(services.parsing_worker.environment.KEI_CATALOG_CHUNKS, chunks ?? nuSeqs)
    assert.equal(services.parsing_service.environment.KEI_CATALOG_CHUNKS, undefined)
    // The worker sends a call's priority only to the extraction servers that schedule by it.
    const scheduled = ['nuextract_model', 'extraction_model'].filter(name =>
      services[name].command[services[name].command.indexOf('--scheduling-policy') + 1] === 'priority')
    assert.deepEqual(services.parsing_worker.environment.KEI_PRIORITY_URLS.split(','),
      scheduled.map(name => `http://${name}:8000/v1/chat/completions`))
    const priorityUrls = services.parsing_worker.environment.KEI_PRIORITY_URLS.split(',')
    assert.equal(priorityUrls[0], services.parsing_worker.environment.KEI_NUEXTRACT_URL)
    // An instruction server in arrival order (compose.qwen4.yaml) is not sent priorities.
    if (scheduled.includes('extraction_model'))
      assert.equal(priorityUrls[1], services.parsing_worker.environment.KEI_EXTRACT_URL)
    assert.equal(services.parsing_service.environment.KEI_PRIORITY_URLS, undefined)
    for (const name of ['nuextract_model', 'extraction_model'])
      assert.equal(services.studio.depends_on[name].condition, 'service_healthy', name)
    // Studio's deployment default names the same served model, on the servers' private addresses.
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_INSTRUCT_URL, 'http://extraction_model:8000/v1')
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_INSTRUCT_MODEL, services.extraction_model.command[0])
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_NUEXTRACT_URL, 'http://nuextract_model:8000/v1')
  } else {
    // Without the servers, Studio offers no deployment default.
    assert.equal(services.studio.environment.FREE_DEPLOYMENT_INSTRUCT_URL, undefined)
    assert.equal(services.parsing_worker.environment.SURYA_INFERENCE_PARALLEL, undefined)
    assert.equal(services.parsing_worker.environment.KEI_CATALOG_CHUNKS, undefined)
  }
  assert.equal(config.volumes['postgres-data'].name.endsWith('_postgres-data'), true)
  assert.equal(config.volumes['parsing-runs'].name.endsWith('_parsing-runs'), true)
}

test("development: the owned parsing stack runs on Studio's database and restarts both source processes", () => {
  const config = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {}), null, {
    ...process.env,
    FREE_TRACE_CAPTURE: '',
    FREE_SCAN_MARKS: '',
  })
  assertPhoenixTracing(config, '')
  assertOwnedParsingTopology(config, false)
  assert.equal(config.services.parsing_worker.environment.FREE_SCAN_MARKS, '')
  assert.equal(new URL(config.services.parsing_worker.environment.KEI_SYSTEM_DATABASE_URL).password, 'kei-development')
  for (const name of ['parsing_service', 'parsing_worker']) {
    const watch = config.services[name].develop.watch
    const source = watch.find(({ action }) => action === 'sync+restart')
    assert.ok(source.path.replaceAll('\\', '/').endsWith('/apps/parsing_service/src'))
    assert.equal(source.target, '/app/src')
    assert.equal(source.initial_sync, true)
    assert.ok(!(source.ignore ?? []).includes('kei_exp/jobs/schema.py'))
    for (const filename of ['pyproject.toml', 'uv.lock', 'Dockerfile'])
      assert.ok(watch.some(({ action, path }) => action === 'rebuild' && path.replaceAll('\\', '/').endsWith(`/${filename}`)))
  }
})

test('database tooling: package exposes only supported operator commands', () => {
  const scripts = JSON.parse(
    readFileSync(resolve(ROOT, 'packages/db/package.json'), 'utf8'),
  ).scripts

  for (const supported of [
    'contract:emit',
    'db:start',
    'db:reset',
    'db:init',
    'db:verify',
    'db:roles',
  ])
    assert.equal(typeof scripts[supported], 'string', supported)

  for (const unsupported of ['db:update', 'db:migrate', 'db:studio'])
    assert.equal(scripts[unsupported], undefined, unsupported)
})

test('development: mock and real Entra Compose profiles render exclusively', () => {
  const mockProfile = deriveDevProfile(parseDevOptions([]), {})
  const mockServices = renderDevelopmentCompose(mockProfile).services
  assert.deepEqual(mockServices['mock-oidc']?.profiles, ['mock-oidc'])
  assert.equal(
    mockServices.studio.depends_on['mock-oidc'].condition,
    'service_started',
  )
  assert.equal(mockServices.studio.depends_on['mock-oidc'].required, false)
  assert.equal(
    mockServices.studio.environment.FREE_ENTRA_MOCK_ISSUER,
    'http://mock-oidc:8080/dev',
  )
  assert.ok(
    mockServices['mock-oidc'].ports.some(
      ({ target, published }) =>
        target === 8080 && String(published) === '8444',
    ),
    'the active mock profile must publish its browser issuer',
  )

  const realProfile = deriveDevProfile(parseDevOptions(['--entra']), {})
  const certificate = resolve(ROOT, '.certs/studio.key')
  const realServices = renderDevelopmentCompose(realProfile, {
    FREE_ENTRA_TENANT_ID: '11111111-2222-4333-8444-555555555555',
    FREE_ENTRA_CLIENT_ID: '66666666-7777-4888-9999-aaaaaaaaaaaa',
    FREE_ENTRA_CLIENT_CERT_THUMBPRINT: 'b'.repeat(64),
    FREE_ENTRA_CLIENT_CERT_PATH: certificate,
  }).services
  assert.equal(realServices['mock-oidc'], undefined)
  assert.equal(realServices.studio.depends_on['mock-oidc'], undefined)
  assert.equal(
    realServices.studio.environment.FREE_ENTRA_MOCK_ISSUER,
    null,
  )
  assert.equal(
    realServices.studio.environment.FREE_ENTRA_MOCK_BROWSER_ISSUER,
    null,
  )
  assert.ok(
    Object.values(realServices).every((service) =>
      (service.ports ?? []).every(
        ({ published }) => String(published) !== '8444',
      ),
    ),
    'the real Entra topology must not bind the mock browser port',
  )
})

test('database roles: only Studio\'s entrypoint receives the administrative URL and the kei password', () => {
  const development = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {}), null, process.env,
    ['--profile', 'eval']).services
  const production = renderProductionCompose({
    ...completeProductionEnvironment('/tmp/free-test-client.pem'), FREE_DEVELOPER_EVAL: '1',
  }).services
  for (const [services, adminPassword, runtimePassword] of [
    [development, 'postgres', 'studio-development'],
    [production, 'a'.repeat(64), 'e'.repeat(64)],
  ]) {
    const admin = new URL(services.studio.environment.FREE_ADMIN_DATABASE_URL)
    assert.deepEqual([admin.username, admin.password, admin.host, admin.pathname], ['postgres', adminPassword, 'db:5432', '/free'])
    // Studio and the evaluation watcher run as the restricted runtime role on the same database.
    for (const name of ['studio', 'eval_watcher']) {
      const runtime = new URL(services[name].environment.DATABASE_URL)
      assert.deepEqual([runtime.username, runtime.password, runtime.host, runtime.pathname],
        ['free_studio', runtimePassword, 'db:5432', '/free'], name)
    }
    for (const [name, service] of Object.entries(services)) {
      if (name === 'studio') continue
      assert.equal(service.environment?.FREE_ADMIN_DATABASE_URL, undefined, name)
      assert.equal(service.environment?.FREE_KEI_POSTGRES_PASSWORD, undefined, name)
      assert.equal(service.environment?.FREE_KEI_QUEUE_DATABASE_URL, undefined, name)
      if (name !== 'db')
        assert.ok(Object.values(service.environment ?? {}).every((value) => !String(value).includes(`:${adminPassword}@`)),
          `${name} holds no administrative database credential`)
    }
  }
})

test('studio entrypoint: migrates and prepares roles as the administrator, then starts Studio without that access', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'free-entrypoint-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  // A stand-in pnpm records each database command with the credentials it sees, and fails when told to.
  const bin = join(directory, 'bin')
  const log = join(directory, 'calls.jsonl')
  spawnSync('mkdir', [bin])
  writeFileSync(join(bin, 'pnpm'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const pick = ['DATABASE_URL', 'FREE_KEI_QUEUE_DATABASE_URL', 'FREE_ADMIN_DATABASE_URL', 'FREE_KEI_POSTGRES_PASSWORD']
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2),
  env: Object.fromEntries(pick.map((name) => [name, process.env[name]])) }) + '\\n')
process.exit(process.env.FREE_TEST_FAIL === process.argv.at(-1) ? 3 : 0)
`, { mode: 0o755 })
  const run = (extra = {}) => spawnSync('sh', [resolve(ROOT, 'docker/studio-entrypoint.sh'),
    process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      CODEX_HOME: join(directory, 'codex'),
      FREE_ADMIN_DATABASE_URL: 'postgresql://postgres:admin-secret@db:5432/free',
      DATABASE_URL: 'postgresql://free_studio:runtime-secret@db:5432/free',
      FREE_KEI_POSTGRES_PASSWORD: 'kei-secret',
      FREE_KEI_QUEUE_DATABASE_URL: 'postgresql://free_kei_queue:queue-secret@db:5432/free',
      ...extra,
    },
    encoding: 'utf8',
  })
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  const started = run()
  assert.equal(started.status, 0, started.stderr)
  assert.deepEqual(calls(), [
    { args: ['--filter', 'db', 'db:init'], env: {
      DATABASE_URL: 'postgresql://postgres:admin-secret@db:5432/free',
      FREE_ADMIN_DATABASE_URL: 'postgresql://postgres:admin-secret@db:5432/free',
      FREE_KEI_POSTGRES_PASSWORD: 'kei-secret',
      FREE_KEI_QUEUE_DATABASE_URL: 'postgresql://free_kei_queue:queue-secret@db:5432/free' } },
    { args: ['--filter', 'db', 'db:roles'], env: {
      DATABASE_URL: 'postgresql://free_studio:runtime-secret@db:5432/free',
      FREE_ADMIN_DATABASE_URL: 'postgresql://postgres:admin-secret@db:5432/free',
      FREE_KEI_POSTGRES_PASSWORD: 'kei-secret',
      FREE_KEI_QUEUE_DATABASE_URL: 'postgresql://free_kei_queue:queue-secret@db:5432/free' } },
  ])
  // The running Studio receives its two restricted roles.
  const studio = JSON.parse(started.stdout)
  assert.equal(studio.DATABASE_URL, 'postgresql://free_studio:runtime-secret@db:5432/free')
  assert.equal(studio.FREE_KEI_QUEUE_DATABASE_URL, 'postgresql://free_kei_queue:queue-secret@db:5432/free')
  assert.equal(studio.FREE_ADMIN_DATABASE_URL, undefined)
  assert.equal(studio.FREE_KEI_POSTGRES_PASSWORD, undefined)
  assert.ok(!JSON.stringify(studio).includes('admin-secret') && !JSON.stringify(studio).includes('kei-secret'))

  // A failed role preparation never starts Studio.
  rmSync(log)
  const refused = run({ FREE_TEST_FAIL: 'db:roles' })
  assert.notEqual(refused.status, 0)
  assert.equal(refused.stdout, '')
  assert.deepEqual(calls().map(({ args }) => args.at(-1)), ['db:init', 'db:roles'])
})

test('services that need a migrated Studio start after it, and each nginx container restarts with it', () => {
  const development = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {})).services
  const production = renderProductionCompose({
    ...completeProductionEnvironment('/tmp/free-test-client.pem'),
    FREE_NGINX: 'container', FREE_DEVELOPER_EVAL: '1',
    FREE_TLS_CERT_PATH: '/tmp/free-test-client.pem', FREE_TLS_KEY_PATH: '/tmp/free-test-client.pem',
  }).services
  // nginx resolves the upstream once; Compose restarts it after recreating or restarting Studio.
  for (const services of [development, production])
    assert.deepEqual(services.nginx.depends_on.studio,
      { condition: 'service_healthy', required: true, restart: true })
  assert.deepEqual(Object.keys(production.eval_watcher.depends_on), ['studio'])
  assert.equal(production.eval_watcher.depends_on.studio.condition, 'service_healthy')
})

test('development enables both CLI deployment connections; the base file leaves them to the operator', () => {
  const services = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {})).services
  assert.equal(services.studio.environment.FREE_DEPLOYMENT_CLI_PROVIDERS, 'codex-cli,claude-code')

  const base = readFileSync(resolve(ROOT, 'compose.yaml'), 'utf8')
  assert.ok(
    base.includes('FREE_DEPLOYMENT_CLI_PROVIDERS: "${FREE_DEPLOYMENT_CLI_PROVIDERS:-}"'),
    'production enables a CLI provider only when the operator sets FREE_DEPLOYMENT_CLI_PROVIDERS',
  )
})

for (const [provider, overlay, login] of [
  ['Codex', 'compose.codex.yaml', { KEI_CODEX_MODEL: 'synthetic-codex-model' }],
  ['Claude Code', 'compose.claude.yaml', { KEI_CLAUDE_MODEL: 'synthetic-claude-model', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-token' }],
]) for (const serverCapacity of ['1', '4']) test(`${provider} parsing deadlines use the worker limit with server capacity ${serverCapacity}`, () => {
  const environment = { ...process.env, FREE_GPU: 'off', ...login, OCR_MAX_NUM_SEQS: serverCapacity }
  const services = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {}), null, environment,
    ['-f', overlay]).services
  assert.equal(services.parsing_worker.environment.SURYA_INFERENCE_PARALLEL, '1')
  assert.equal(services.studio.environment.FREE_PARSING_OCR_PARALLEL,
    services.parsing_worker.environment.SURYA_INFERENCE_PARALLEL)
})

test('Article and Catalog do not require a deployment rollout gate', () => {
  const services = renderDevelopmentCompose(deriveDevProfile(parseDevOptions([]), {})).services
  assert.equal(services.studio.environment.FREE_CATALOG_METHOD, undefined)
  const base = readFileSync(resolve(ROOT, 'compose.yaml'), 'utf8')
  assert.ok(!base.includes('FREE_CATALOG_METHOD'), 'Catalog has no rollout gate')
})

test('app shell: the production policy is strict about script, workers and framing', async () => {
  const { APP_SHELL_CONTENT_SECURITY_POLICY } = await import('../apps/studio/server/contentSecurityPolicy.ts')
  const policy = new Map(
    APP_SHELL_CONTENT_SECURITY_POLICY.split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name, sources]),
  )
  assert.deepEqual(policy.get('script-src'), ["'self'"])
  // `blob:` only: the Excel export's zip writer deflates a large workbook part in a Blob-URL Worker.
  assert.deepEqual(policy.get('worker-src'), ["'self'", 'blob:'])
  assert.deepEqual(policy.get('frame-ancestors'), ["'none'"])
  assert.deepEqual(policy.get('object-src'), ["'none'"])
  for (const source of policy.get('script-src'))
    assert.ok(
      source !== "'unsafe-inline'" && source !== "'unsafe-eval'" && !/^'sha(256|384|512)-/.test(source),
      `script-src must not allow ${source}`,
    )
  assert.equal(policy.has('form-action'), false)

  const staticClient = readFileSync(resolve(ROOT, 'apps/studio/server/static.ts'), 'utf8')
  assert.ok(staticClient.includes('APP_SHELL_CONTENT_SECURITY_POLICY'), 'the app shell response sends the policy')
})

// The frozen lockfile covers all pnpm workspace members, including those Studio never imports.
const workspaceManifests = globSync(['apps/*/package.json', 'packages/*/package.json'], { cwd: ROOT })
  .map((path) => path.replaceAll('\\', '/'))

test('development: Studio watches workspace manifests and rebuild-owned database inputs', () => {
  const result = spawnSync(
    'docker',
    [
      'compose',
      '-f',
      'compose.yaml',
      '-f',
      'compose.override.yaml',
      'config',
      '--format',
      'json',
    ],
    {
      cwd: ROOT,
      env: developmentComposeEnvironment(
        undefined,
        process.env,
        Buffer.alloc(32, 8).toString('base64'),
      ),
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  assert.equal(result.status, 0, result.stderr)
  const watch = JSON.parse(result.stdout).services.studio.develop.watch
  const rule = (action, suffix) =>
    watch.find(
      ({ path, action: candidate }) =>
        candidate === action && path.replaceAll('\\', '/').endsWith(suffix),
    )

  // Server code runs in the Studio process, so it restarts the container; browser source is carved out of that rule.
  const studioServer = rule('sync+restart', '/apps/studio')
  assert.equal(studioServer?.target, '/workspace/apps/studio')
  assert.equal(studioServer?.initial_sync, true)
  for (const ignored of ['package.json', 'src/', 'e2e/', 'node_modules/'])
    assert.ok(studioServer.ignore.includes(ignored), `${ignored} must not travel with Studio's server code`)
  const browserSource = rule('sync', '/apps/studio/src')
  assert.equal(browserSource?.target, '/workspace/apps/studio/src')
  assert.equal(browserSource?.initial_sync, true)
  assert.deepEqual(
    watch.filter(({ action }) => action === 'sync'),
    [browserSource],
    'only browser source hot-reloads in place',
  )

  for (const name of ['studio-configuration', 'extraction', 'extraction-result-export']) {
    const source = rule('sync+restart', `/packages/${name}`)
    assert.deepEqual(
      { target: source?.target, initialSync: source?.initial_sync, ignore: source?.ignore },
      { target: `/workspace/packages/${name}`, initialSync: true, ignore: ['package.json', 'node_modules/'] },
      name,
    )
  }
  const databaseSource = rule('sync+restart', '/packages/db')
  assert.equal(databaseSource?.target, '/workspace/packages/db')
  assert.equal(databaseSource?.initial_sync, true)
  for (const rebuildOwnedInput of [
    'prisma-next.config.ts',
    'migrations/',
    'src/prisma/contract.prisma',
  ])
    assert.ok(
      databaseSource?.ignore.includes(rebuildOwnedInput),
      `${rebuildOwnedInput} must not be generically synced`,
    )
  const rebuildPaths = watch
    .filter(({ action }) => action === 'rebuild')
    .map(({ path }) => path.replaceAll('\\', '/'))
  for (const rebuildOwnedInput of [
    '/packages/db/prisma-next.config.ts',
    '/packages/db/src/prisma/contract.prisma',
    '/packages/db/migrations',
  ])
    assert.ok(
      rebuildPaths.some((path) => path.endsWith(rebuildOwnedInput)),
      `${rebuildOwnedInput} must rebuild the Studio image`,
    )
  for (const manifest of workspaceManifests)
    assert.ok(
      rebuildPaths.some((path) => path.endsWith('/' + manifest)),
      `${manifest} must rebuild the Studio image`,
    )
})

test('image: all workspace manifests precede Studio dependency installation', () => {
  const dockerfile = readFileSync(
    resolve(ROOT, 'apps/studio/Dockerfile'),
    'utf8',
  )
  const install = dockerfile.indexOf('pnpm install --frozen-lockfile')
  const source = dockerfile.indexOf('COPY . .')
  for (const manifest of workspaceManifests) {
    const directory = manifest.slice(0, -'package.json'.length)
    const copy = dockerfile.indexOf(`COPY ${manifest} ${directory}`)
    assert.ok(copy >= 0 && copy < install, `${manifest} must precede the frozen install`)
  }
  assert.ok(
    install < source,
    'workspace source must remain outside the manifest-first dependency layer',
  )
})

test('image: Studio installs no keyring and starts no D-Bus', () => {
  const dockerfile = readFileSync(resolve(ROOT, 'apps/studio/Dockerfile'), 'utf8')
  for (const forbidden of [
    'gnome-keyring',
    'dbus-daemon',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
  ]) {
    assert.ok(!dockerfile.includes(forbidden), `the Studio image must not mention ${forbidden}`)
  }
  const entrypoint = readFileSync(resolve(ROOT, 'docker/studio-entrypoint.sh'), 'utf8')
  for (const forbidden of ['dbus-daemon', 'gnome-keyring-daemon']) {
    assert.ok(!entrypoint.includes(forbidden), `the Studio entrypoint must not start ${forbidden}`)
  }
  assert.match(entrypoint, /: "\$\{CODEX_HOME:\?CODEX_HOME must be set\}"/)
  const manifest = JSON.parse(
    readFileSync(resolve(ROOT, 'apps/studio/package.json'), 'utf8'),
  )
  for (const dependency of ['@napi-rs/keyring', 'env-paths']) {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      assert.equal(
        manifest[field]?.[dependency],
        undefined,
        `Studio must not depend on ${dependency}`,
      )
    }
  }
})

test('proxy parity: the shared fragment renders and passes nginx -t for the host wrapper', (t) => {
  const template = readFileSync(
    resolve(ROOT, 'docker/nginx/free-studio-locations.inc.template'),
    'utf8',
  )
  const rendered = renderNginxLocations(template, {
    STUDIO_BASE_PATH: '/free',
    FREE_STUDIO_UPSTREAM: '127.0.0.1:5173',
  })
  assert.match(rendered, /location = \/free|location \/free|\/free/)
  assert.ok(!rendered.includes('${'), 'no unrendered placeholders')

  const directory = mkdtempSync(join(tmpdir(), 'free-nginx-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'free-studio-locations.conf'), rendered)
  writeFileSync(
    join(directory, 'wrapper.conf'),
    [
      // The http-level map the fragment documents for its including wrapper.
      'map $http_upgrade $free_connection_upgrade {',
      '  default upgrade;',
      "  '' close;",
      '}',
      'server {',
      '  listen 8080;',
      '  server_name free.example.org;',
      '  include /etc/nginx/free-test/free-studio-locations.conf;',
      '}',
      '',
    ].join('\n'),
  )
  const result = spawnSync(
    'docker',
    [
      'run', '--rm',
      '-v', `${directory}:/etc/nginx/free-test:ro`,
      '-v', `${directory}/wrapper.conf:/etc/nginx/conf.d/wrapper.conf:ro`,
      'nginx:alpine', 'nginx', '-t',
    ],
    { encoding: 'utf8', timeout: 300_000 },
  )
  assert.equal(result.status, 0, result.stderr)
})

test('no committed secrets: tracked files carry no credential material', () => {
  const listing = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
  const files = listing.stdout.split('\n').filter(Boolean)
  const suspicious = files.filter((file) => /(^|\/)\.env$|\.pem$|\.key$|\.pfx$/.test(file))
  assert.deepEqual(suspicious, [])
})
