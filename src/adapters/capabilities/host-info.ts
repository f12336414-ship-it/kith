import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

async function probe(file: string, args: string[]) {
  try {
    const { stdout } = await promisify(execFile)(file, args, { timeout: 4000, maxBuffer: 524288 });
    return stdout.trim() || null;
  } catch { return null; }
}

async function graphics() {
  const raw = await probe('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json']);
  if (!raw) return null;
  try {
    const devices = JSON.parse(raw).SPDisplaysDataType as { sppci_model?: string }[];
    return devices.map(d => d.sppci_model).filter(name => typeof name === 'string');
  } catch { return null; }
}

export async function hostInfo() {
  const cpus = os.cpus();
  const [productVersion, buildVersion, gpuModels, arm] = process.platform === 'darwin' ? await Promise.all([
    probe('/usr/bin/sw_vers', ['-productVersion']), probe('/usr/bin/sw_vers', ['-buildVersion']),
    graphics(), probe('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64']),
  ]) : [null, null, null, null];
  return {
    platform: process.platform, kernelRelease: os.release(), productVersion, buildVersion,
    architecture: arm === '1' ? 'arm64' : os.machine(), cpuModel: cpus[0]?.model ?? null,
    logicalCpus: cpus.length, memoryBytes: os.totalmem(), gpuModels,
  };
}
