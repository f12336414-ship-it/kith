// Audited local-owner launcher for AGY qualification probes and one-time private /dev/tty OAuth login.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { GoalAcpDockerCli } from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
import { GoalAgyPrivateTerminal } from '../dist/adapters/sandbox/goal-agy-private-terminal.js';
import { SqliteGoalAgyOwnerTickets } from '../dist/adapters/storage/sqlite-goal-agy-owner-ticket.js';
import { SqliteGoalAgyQualificationResources } from '../dist/adapters/storage/sqlite-goal-agy-qualification.js';
import { GoalAgyQualificationController } from '../dist/wiring/goal-agy-qualification-controller.js';
import { agyOwnerLoginScope, runAgyOwnerLoginAtLocalTerminal } from '../dist/wiring/goal-agy-owner-login.js';
import { newAgyProtocolProbeVolume, agyArtifact } from '../dist/wiring/goal-native-agy-qualification.js';
import { reviewedNativeAuthVolume } from '../dist/wiring/goal-native-config.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_DIR = join(REPO_ROOT, 'workspace');
const SETTINGS_PATH = join(WORKSPACE_DIR, 'config', 'settings.json');
const QUALIFICATION_DB_PATH = join(WORKSPACE_DIR, 'agy-qualification.db');
const REVIEW_JSON_PATH = join(WORKSPACE_DIR, 'agy-qualification-review.json');
const REVIEWS_DIR = join(WORKSPACE_DIR, 'agy-qualification-reviews');

const IMAGE_ID = (process.env.KITH_GOAL_AGY_QUALIFICATION_IMAGE_ID || 'c3e05d08c2c25310c7c59910e555ecdd679c2ec57ae32de08ed376a9fe0a6026').replace(/^sha256:/, '');
const BASE_IMAGE_ID = (process.env.KITH_GOAL_AGY_QUALIFICATION_BASE_IMAGE_ID || '57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202').replace(/^sha256:/, '');
const PLATFORM = 'linux/arm64';
const ARTIFACT_SHA256 = '857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69';

const DIST_MODULES = [
  'goal-agy-qualification-entry.js',
  'goal-agy-qualification-protocol.js',
  'goal-acp-guest-relay.js',
  'goal-acp-guest-proxy.js',
  'goal-acp-guest-tunnels.js',
  'goal-acp-relay-frame.js',
];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const canonicalDigest = (value) => sha256(JSON.stringify(value));

function readCurrentAgyConnection(targetId) {
  const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  const connections = settings?.models?.connections;
  if (!Array.isArray(connections)) return null;
  const matches = connections.filter((c) => c?.kind === 'acp' && c?.acp?.preset === 'agy');
  if (!matches.length) return null;
  let conn;
  if (targetId) {
    conn = matches.find((c) => c.id === targetId);
    if (!conn) throw Error('AGY connection not found: ' + targetId);
  } else if (matches.length === 1) {
    conn = matches[0];
  } else {
    throw Error('Multiple AGY connections found; pass --connection-id <id> (' + matches.map((c) => `${c.name}=${c.id}`).join(', ') + ')');
  }
  const revision = settings?.models?.revision;
  if (typeof conn?.id !== 'string' || !conn.id || revision === undefined || revision === null) return null;
  const proxyUrl = typeof settings?.network?.proxyUrl === 'string' ? settings.network.proxyUrl : '';
  const profileId = typeof conn?.acp?.profileId === 'string' && conn.acp.profileId ? conn.acp.profileId : undefined;
  return {
    id: conn.id,
    revision: String(revision),
    ...(profileId !== undefined ? { profileId } : {}),
    proxyUrl,
    totalAgyCount: matches.length,
  };
}

function openQualificationDb() {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  const db = new DatabaseSync(QUALIFICATION_DB_PATH);
  fs.chmodSync(QUALIFICATION_DB_PATH, 0o600);
  const resources = new SqliteGoalAgyQualificationResources(
    db,
    (a) => a.taskId === 'qualification:' + a.id && a.leaseToken === a.id,
  );
  const tickets = new SqliteGoalAgyOwnerTickets(db);
  return { db, resources, tickets };
}

async function createAndBootstrapVolume(cli, volume, imageId) {
  const existing = await cli.command([
    'volume', 'ls', '--filter', 'name=^' + volume.name + '$', '--format', '{{.Name}}',
  ]);
  let created = false;
  if (!existing) {
    await cli.command([
      'volume', 'create', '--driver', 'local',
      '--label', 'kith.native.profile=' + volume.profile,
      '--label', 'kith.native.provider=' + volume.providerId,
      volume.name,
    ]);
    created = true;
  }
  if (created) {
    await cli.command([
      'run', '--rm', '--network=none', '--read-only',
      '--cap-drop=ALL', '--cap-add=CHOWN', '--security-opt=no-new-privileges=true',
      '--user=0:0',
      '--mount', 'type=volume,src=' + volume.name + ',dst=/home/kith/native-auth,volume-nocopy',
      '--entrypoint=/usr/bin/chown',
      'sha256:' + imageId,
      '65532:65532', '/home/kith/native-auth',
    ]);
  }
  await cli.checkAuthVolume(volume);
  const attached = await cli.command([
    'container', 'ls', '--all', '--filter', 'volume=' + volume.name, '--format', '{{.ID}}',
  ]);
  if (attached) throw Error('Credential volume is already attached to a container: ' + volume.name);
  return created;
}

async function runPrepare(targetId) {
  const cli = new GoalAcpDockerCli();
  const daemonId = await cli.daemon();
  await cli.checkImage(IMAGE_ID);
  await cli.checkImage(BASE_IMAGE_ID);

  const expectedArtifact = agyArtifact(PLATFORM).sha256;
  if (expectedArtifact !== ARTIFACT_SHA256) throw Error('Pinned AGY artifact SHA256 mismatch');

  const current = readCurrentAgyConnection(targetId);
  if (!current) throw Error('Expected an AGY ACP connection in workspace/config/settings.json');

  const distFilesSha256 = {};
  for (const name of DIST_MODULES) {
    const filePath = join(REPO_ROOT, 'dist', 'adapters', 'sandbox', name);
    distFilesSha256[name] = sha256(fs.readFileSync(filePath));
  }

  const { db, resources } = openQualificationDb();
  try {
    const controller = new GoalAgyQualificationController({
      cli,
      resources,
      authority: {
        reviewedImage: (img) => img === IMAGE_ID,
        reviewedDaemon: (d) => d === daemonId,
        authorizeLogin: async () => false,
        reviewAuthorizationUrl: () => false,
      },
    });

    const runProbe = async (stage) => {
      const volume = newAgyProtocolProbeVolume();
      const created = await createAndBootstrapVolume(cli, volume, IMAGE_ID);
      try {
        const res = await controller.run({
          stage,
          imageId: IMAGE_ID,
          volume,
          proxyUrl: current.proxyUrl,
          signal: new AbortController().signal,
        });
        return { volume, res };
      } finally {
        if (created) {
          await cli.command(['volume', 'rm', volume.name]).catch(() => {});
        }
      }
    };

    const probe1 = await runProbe('selftest');
    if (probe1.res.observation !== 'protocol_preflight_passed_auth_required' || probe1.res.stopped !== 'confirmed') {
      throw Error('Protocol probe failed: ' + JSON.stringify(probe1.res));
    }

    const probe2 = await runProbe('authorization_metadata');
    if (
      probe2.res.observation !== 'authorization_metadata_observed' ||
      probe2.res.stopped !== 'confirmed' ||
      !/^[a-f0-9]{64}$/.test(probe2.res.authorizationMetadataDigest ?? '')
    ) {
      throw Error('Authorization metadata probe 1 failed: ' + JSON.stringify(probe2.res));
    }

    const probe3 = await runProbe('authorization_metadata');
    if (
      probe3.res.observation !== 'authorization_metadata_observed' ||
      probe3.res.stopped !== 'confirmed' ||
      !/^[a-f0-9]{64}$/.test(probe3.res.authorizationMetadataDigest ?? '')
    ) {
      throw Error('Authorization metadata probe 2 failed: ' + JSON.stringify(probe3.res));
    }

    if (probe2.res.authorizationMetadataDigest !== probe3.res.authorizationMetadataDigest) {
      throw Error('Authorization metadata digest mismatch between independent probes');
    }

    const authVolume = reviewedNativeAuthVolume('agy', current.id, current.profileId);
    await createAndBootstrapVolume(cli, authVolume, IMAGE_ID);

    const protocol = {
      imageId: IMAGE_ID,
      daemonId,
      probeVolumeProfile: probe1.volume.profile,
      stopped: 'confirmed',
      observation: 'protocol_preflight_passed_auth_required',
    };
    const metadata = [
      {
        imageId: IMAGE_ID,
        daemonId,
        probeVolumeProfile: probe2.volume.profile,
        stopped: 'confirmed',
        observation: 'authorization_metadata_observed',
        authorizationMetadataDigest: probe2.res.authorizationMetadataDigest,
      },
      {
        imageId: IMAGE_ID,
        daemonId,
        probeVolumeProfile: probe3.volume.profile,
        stopped: 'confirmed',
        observation: 'authorization_metadata_observed',
        authorizationMetadataDigest: probe3.res.authorizationMetadataDigest,
      },
    ];

    const buildManifestDigest = canonicalDigest([
      PLATFORM, IMAGE_ID, BASE_IMAGE_ID, ARTIFACT_SHA256, distFilesSha256,
    ]);
    const reviewDigest = canonicalDigest([
      'agy-owner-review-v1', PLATFORM, IMAGE_ID, daemonId, protocol, metadata,
    ]);

    const review = {
      platform: PLATFORM,
      imageId: IMAGE_ID,
      baseImageId: BASE_IMAGE_ID,
      artifactSha256: ARTIFACT_SHA256,
      buildManifestDigest,
      daemonId,
      reviewDigest,
      protocol,
      metadata,
      connectionId: current.id,
      connectionRevision: current.revision,
      ...(current.profileId !== undefined ? { profileId: current.profileId } : {}),
      freshVolumeProfile: authVolume.profile,
    };

    const scopeDigest = agyOwnerLoginScope(review, current.proxyUrl);
    if (!scopeDigest) throw Error('agyOwnerLoginScope rejected the prepared review');

    fs.mkdirSync(REVIEWS_DIR, { recursive: true, mode: 0o700 });
    const scopedPath = join(REVIEWS_DIR, `${current.id}.json`);
    fs.writeFileSync(scopedPath, JSON.stringify(review, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(scopedPath, 0o600);
    if (current.totalAgyCount === 1) {
      fs.writeFileSync(REVIEW_JSON_PATH, JSON.stringify(review, null, 2) + '\n', { mode: 0o600 });
      fs.chmodSync(REVIEW_JSON_PATH, 0o600);
    }

    console.log(JSON.stringify({
      daemonId,
      imageId: IMAGE_ID,
      volumeName: authVolume.name,
      volumeProfile: authVolume.profile,
      authorizationMetadataDigest: probe2.res.authorizationMetadataDigest,
      scopeDigest,
      probesPassed: 3,
    }, null, 2));
  } finally {
    db.close();
  }
}

async function runOwnerLogin(targetId) {
  // Fail closed before touching DB or Docker if not running in a private local Mac TTY.
  new GoalAgyPrivateTerminal();

  const current = readCurrentAgyConnection(targetId);
  if (!current) throw Error('Expected an AGY ACP connection in workspace/config/settings.json');
  const scopedPath = join(REVIEWS_DIR, `${current.id}.json`);
  const reviewPath = fs.existsSync(scopedPath) ? scopedPath : REVIEW_JSON_PATH;
  const review = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));

  const scope = agyOwnerLoginScope(review, current.proxyUrl);
  if (!scope) throw Error('Reviewed owner login scope invalid or out of date');

  const cli = new GoalAcpDockerCli();
  const { db, resources, tickets } = openQualificationDb();
  try {
    const decisionDigest = sha256(randomUUID());
    const now = Date.now();
    if (!tickets.issue(decisionDigest, scope, now, now + 15 * 60_000)) {
      throw Error('Failed to issue one-use owner decision ticket');
    }

    const result = await runAgyOwnerLoginAtLocalTerminal({
      review,
      decisionDigest,
      tickets,
      resources,
      cli,
      proxyUrl: current.proxyUrl,
      currentConnection: async () => readCurrentAgyConnection(current.id),
    });

    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.observation === 'local_auth_present' && result.stopped === 'confirmed' ? 0 : 1;
  } finally {
    db.close();
  }
}

async function main(args) {
  let prepare = false;
  let connectionId;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prepare') prepare = true;
    else if (args[i] === '--connection-id' && args[i + 1]) { connectionId = args[++i]; }
    else throw Error('Usage: run-agy-owner-login.mjs [--prepare] [--connection-id <id>]');
  }
  if (prepare) {
    await runPrepare(connectionId);
    return;
  }
  await runOwnerLogin(connectionId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
