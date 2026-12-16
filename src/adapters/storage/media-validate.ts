import { execFileSync } from 'node:child_process';

interface IsoBox {
  type: string;
  start: number;
  end: number;
  dataStart: number;
}

let ffprobeAvailable: boolean | null = null;

function walkBoxes(buf: Buffer, start: number, limit: number): IsoBox[] | null {
  const out: IsoBox[] = [];
  let pos = start;
  while (pos < limit) {
    if (pos + 8 > limit) return null;
    const rawSize = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
    let size = rawSize;
    let headerLen = 8;
    if (rawSize === 1) {
      if (pos + 16 > limit) return null;
      const hi = buf.readUInt32BE(pos + 8);
      const lo = buf.readUInt32BE(pos + 12);
      size = hi * 2 ** 32 + lo;
      headerLen = 16;
    } else if (rawSize === 0) {
      size = limit - pos;
    }
    if (size < headerLen || pos + size > limit) return null;
    out.push({ type, start: pos, end: pos + size, dataStart: pos + headerLen });
    pos += size;
  }
  return out;
}

function findBoxes(buf: Buffer, box: IsoBox, target: string): IsoBox[] {
  const children = walkBoxes(buf, box.dataStart, box.end);
  if (!children) return [];
  const hits: IsoBox[] = [];
  for (const ch of children) {
    if (ch.type === target) hits.push(ch);
    else if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta'].includes(ch.type)) {
      hits.push(...findBoxes(buf, ch, target));
    }
  }
  return hits;
}

function hasPlayableIsoVideoTrack(buf: Buffer, ext: string): { valid: boolean; reason?: string } {
  const top = walkBoxes(buf, 0, buf.length);
  if (!top || top.length === 0) return { valid: false, reason: 'MP4/MOV 容器结构损坏' };
  const firstType = top[0].type;
  const validHead = firstType === 'ftyp' || (ext === '.mov' && ['moov', 'mdat', 'wide'].includes(firstType));
  if (!validHead) return { valid: false, reason: '视频文件头无效，无法播放' };

  const mdatBoxes = top.filter((b) => b.type === 'mdat' && b.end - b.dataStart > 0);
  if (mdatBoxes.length === 0) return { valid: false, reason: '视频缺少有效媒体数据 (mdat)，无法播放' };

  const moovBoxes = top.filter((b) => b.type === 'moov');
  if (moovBoxes.length === 0) return { valid: false, reason: '视频缺少元数据 (moov)，无法播放' };

  for (const moov of moovBoxes) {
    const traks = (walkBoxes(buf, moov.dataStart, moov.end) ?? []).filter((b) => b.type === 'trak');
    for (const trak of traks) {
      const hdlrs = findBoxes(buf, trak, 'hdlr');
      const isVideo = hdlrs.some((h) => h.end - h.dataStart >= 12 && buf.subarray(h.dataStart + 8, h.dataStart + 12).toString('ascii') === 'vide');
      if (!isVideo) continue;
      const stsz = findBoxes(buf, trak, 'stsz')[0];
      if (stsz && stsz.end - stsz.dataStart >= 12 && buf.readUInt32BE(stsz.dataStart + 8) > 0) return { valid: true };
      const stts = findBoxes(buf, trak, 'stts')[0];
      if (stts && stts.end - stts.dataStart >= 8 && buf.readUInt32BE(stts.dataStart + 4) > 0) return { valid: true };
    }
  }
  return { valid: false, reason: '视频未包含有效可播放视频帧' };
}

function hasWebmTracks(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 32 || !buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return { valid: false, reason: 'WebM 文件头无效，无法播放' };
  }
  const hasSeg = buf.includes(Buffer.from([0x18, 0x53, 0x80, 0x67]));
  const hasTracks = buf.includes(Buffer.from([0x16, 0x54, 0xae, 0x6b]));
  const hasCluster = buf.includes(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  return hasSeg && hasTracks && hasCluster
    ? { valid: true }
    : { valid: false, reason: 'WebM 缺少轨道或媒体帧簇，无法播放' };
}

function probeWithFfprobe(filePath: string): { checked: boolean; valid: boolean; reason?: string } {
  if (ffprobeAvailable === false) return { checked: false, valid: true };
  try {
    const stdout = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', filePath],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    ffprobeAvailable = true;
    const parsed = JSON.parse(stdout || '{}') as { streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
    const stream = parsed.streams?.find((s) => s.codec_type === 'video' && Number(s.width) > 0 && Number(s.height) > 0);
    return stream ? { checked: true, valid: true } : { checked: true, valid: false, reason: 'ffprobe 未检测到有效视频流或宽高' };
  } catch (err) {
    const info = err && typeof err === 'object' ? (err as { code?: unknown; killed?: unknown }) : {};
    if (info.code === 'ENOENT') {
      ffprobeAvailable = false;
      return { checked: false, valid: true };
    }
    if (info.code === 'ETIMEDOUT' || info.killed === true) {
      return { checked: false, valid: true };
    }
    ffprobeAvailable = true;
    return { checked: true, valid: false, reason: 'ffprobe 解析视频流失败，无法播放' };
  }
}

export function validateVideoMedia(filePath: string, buf: Buffer, ext: string): { valid: boolean; reason?: string } {
  const structural = ext === '.webm' ? hasWebmTracks(buf) : hasPlayableIsoVideoTrack(buf, ext);
  if (!structural.valid) return structural;
  const probe = probeWithFfprobe(filePath);
  return probe.checked && !probe.valid ? { valid: false, reason: probe.reason } : { valid: true };
}
