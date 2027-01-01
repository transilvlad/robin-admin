#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('../..', import.meta.url));
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const problems = [];
const dockerfile = read('client/Dockerfile');
const stages = dockerfile.split(/\r?\n/).filter((line) => /^FROM\s/i.test(line));
const builder = stages.find((line) => /\sAS\s+builder\s*$/i.test(line));
const runtime = stages.find((line) => /\sAS\s+runtime\s*$/i.test(line));

// The UI is static output. Executing its Node/Rolldown toolchain for each target
// architecture put the ARM64 release build under QEMU and stalled graph parsing.
if (!builder || !/^FROM\s+--platform=\$BUILDPLATFORM\s+\S+\s+AS\s+builder\s*$/i.test(builder)) {
  problems.push('Client compilation must run on $BUILDPLATFORM, not the target architecture.');
}
if (!runtime || /--platform=/.test(runtime)) {
  problems.push('The client runtime must retain Buildx target-platform selection.');
}
if (!/^COPY\s+--from=builder\b.*\s\/app\/dist\s+/m.test(dockerfile)
  || /^COPY\s+--from=builder\b.*node_modules/m.test(dockerfile)) {
  problems.push('Only architecture-independent client dist output may cross into the runtime.');
}

const workflow = read('.github/workflows/release.yml');
const jobsIn = (text) => new Map([...text.slice(text.search(/^jobs:/m)).matchAll(/^  ([\w-]+):\r?\n([\s\S]*?)(?=^  [\w-]+:\r?\n|(?![\s\S]))/gm)]
  .map((match) => [match[1], match[2]]));
const jobs = jobsIn(workflow);
const imageJobs = ['build-and-push-client', 'build-and-push-server', 'build-and-push-installer'];
const needsOf = (job) => {
  const value = job?.match(/^    needs:\s*(\[[^\]]+\]|[\w-]+)\s*$/m)?.[1] ?? '';
  return value.replace(/^\[|\]$/g, '').split(',').map((name) => name.trim());
};
const needs = needsOf(jobs.get('release'));
for (const name of ['build', 'agent', 'beacon', ...imageJobs]) {
  if (!needs.includes(name)) problems.push(`Creating a release must wait for ${name} to succeed.`);
}
// Nothing is published while a check of any part of the release can still fail.
for (const [name, before] of [['agent', ['build', 'scan-images', 'beacon']], ...imageJobs.map((job) => [job, ['build', 'scan-images', 'agent', 'beacon']])]) {
  for (const check of before) {
    if (!needsOf(jobs.get(name)).includes(check)) problems.push(`${name} must not publish before ${check} succeeded.`);
  }
}
const scanJob = jobs.get('scan-images') ?? '';
if (!/image: \[client, server, installer\]/.test(scanJob) || !/exit-code: '1'/.test(scanJob) || /push: true/.test(scanJob)) {
  problems.push('scan-images must scan the client, server and installer images without pushing them.');
}
const agentWorkflow = read('.github/workflows/agent-release.yml');
const beaconWorkflow = read('.github/workflows/beacon-release.yml');
if (!needsOf(jobsIn(agentWorkflow).get('release-image')).includes('release-binaries')) {
  problems.push('The agent image must not be published before its binaries passed their scan.');
}

// One job publishes the release: two would replace each other's files, or
// publish it before all are there.
if ([workflow, agentWorkflow, beaconWorkflow].join('\n').match(/action-gh-release@|gh release (?:create|upload)/g)?.length !== 1) {
  problems.push('Only the release job of release.yml may attach files to the GitHub Release.');
}
const release = jobs.get('release') ?? '';
if (!/^          pattern: release-\*\s*$/m.test(release)
  || !/name: release-agent\s/.test(agentWorkflow) || !/name: release-beacon\s/.test(beaconWorkflow)
  || [...(jobs.get('build') ?? '').matchAll(/upload-artifact@.*\r?\n        with:\r?\n          name: (\S+)/g)].some(([, name]) => !name.startsWith('release-'))) {
  problems.push('The release must collect the files made for it by name (release-*).');
}
if (!/draft: true/.test(release) || !/--draft=false/.test(release) || !/prerelease: \$\{\{ contains\(needs\.build\.outputs\.version, '-'\) \}\}/.test(release)) {
  problems.push('The release must stay a draft until its files are attached, and be a prerelease for a version with a hyphen.');
}
// Latest moves in one job, after every image is published: a job that pushed it
// with its own image would leave latest on two releases when a later one fails.
const tagLatest = jobs.get('tag-latest') ?? '';
for (const name of ['agent', ...imageJobs]) {
  if (!needsOf(tagLatest).includes(name)) problems.push(`tag-latest must not move latest before ${name} succeeded.`);
}
if (!/^    if: github\.event_name == 'push' && !contains\(github\.ref_name, '-'\)\s*$/m.test(tagLatest)) {
  problems.push('A prerelease must not become the latest image.');
}
if (!/for image in "\$CLIENT_IMAGE" "\$SERVER_IMAGE" "\$INSTALLER_IMAGE" "\$AGENT_IMAGE"; do\r?\n\s+docker buildx imagetools create --tag "\$image:latest" "\$image:\$version"/.test(tagLatest)) {
  problems.push('tag-latest must point latest of the client, server, installer and agent images at the released version.');
}
for (const name of imageJobs) {
  // metadata-action adds latest to a stable semver tag unless told not to.
  if (!/^          flavor: \|\r?\n\s+latest=false\s*$/m.test(jobs.get(name) ?? '')) {
    problems.push(`${name} must turn off the latest tag metadata-action adds by itself.`);
  }
}
for (const [name, text] of [['agent-release.yml', agentWorkflow], ...[...jobs].filter(([name]) => name !== 'tag-latest').map(([name, job]) => [`release.yml ${name}`, job])]) {
  if (/^(?!\s*#).*(:latest\b|value=latest)/m.test(text)) {
    problems.push(`${name} must not tag an image latest; tag-latest does, once all are published.`);
  }
}
for (const name of imageJobs) {
  const job = jobs.get(name) ?? '';
  if (!/^          platforms: linux\/amd64,linux\/arm64\s*$/m.test(job)) {
    problems.push(`${name} must still publish both advertised architectures.`);
  }
  if (!/provenance: true/.test(job) || !/sbom: true/.test(job)
    || !/exit-code: '1'/.test(job) || !/cosign sign --yes/.test(job)) {
    problems.push(`${name} must retain the blocking scan, provenance, SBOM and signature.`);
  }
}

if (problems.length) {
  console.error(`Release build contract failed:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log('Release build contract passed: native client compilation, target runtimes and image-gated releases.');
}
