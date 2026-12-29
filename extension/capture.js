// tabCapture fixes its source geometry when getUserMedia opens the stream.
// applyConstraints() alone can report requested sizes while emitting transposed
// or letterboxed frames. Open a fresh stream with an explicit physical rectangle.
export function captureConstraints(streamId, width, height) {
  if (typeof streamId !== 'string' || !streamId) throw new Error('Missing tab capture stream id.');
  if (![width, height].every(n => Number.isInteger(n) && n >= 16 && n <= 8192)) throw new Error('Invalid capture dimensions.');
  return { audio: false, video: { mandatory: {
    chromeMediaSource: 'tab', chromeMediaSourceId: streamId,
    minWidth: width, maxWidth: width, minHeight: height, maxHeight: height, maxFrameRate: 60,
  } } };
}
export function videoEncodingPolicy({ source = 'tab', degradationPreference = 'balanced', width = 1280, height = 720 } = {}) {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1280;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 720;
  const pixels = safeWidth * safeHeight;
  const contentHint = degradationPreference === 'maintain-framerate' ? 'motion' : 'detail';
  if (source === 'debugger') {
    const highDetail = degradationPreference === 'maintain-resolution';
    return {
      contentHint,
      degradationPreference,
      scaleResolutionDownBy: 1,
      maxFramerate: 30,
      maxBitrate: Math.min(highDetail ? 16_000_000 : 14_000_000,
        Math.max(highDetail ? 5_000_000 : 4_000_000, Math.round(pixels * (highDetail ? 4.5 : 4)))),
    };
  }
  if (degradationPreference === 'maintain-resolution') {
    return {
      contentHint,
      degradationPreference,
      scaleResolutionDownBy: 1,
      maxFramerate: 30,
      maxBitrate: Math.min(16_000_000, Math.max(4_000_000, Math.round(pixels * 4.5))),
    };
  }
  return {
    contentHint,
    degradationPreference,
    scaleResolutionDownBy: 1,
    maxFramerate: 60,
    maxBitrate: Math.min(14_000_000, Math.max(3_000_000, Math.round(pixels * 3.5))),
  };
}
export function preferredVideoCodecs(codecs, degradationPreference = 'balanced') {
  if (!Array.isArray(codecs) || !codecs.length) return [];
  const rank = codec => {
    const mime = String(codec?.mimeType || '').toLowerCase();
    const fmtp = String(codec?.sdpFmtpLine || '').toLowerCase();
    if (degradationPreference === 'maintain-framerate') {
      if (mime === 'video/h264') return 0;
      if (mime === 'video/vp9') return fmtp.includes('profile-id=0') ? 1 : 2;
      if (mime === 'video/vp8') return 3;
      return 4;
    }
    if (mime === 'video/vp9') return fmtp.includes('profile-id=0') ? 0 : 1;
    if (mime === 'video/h264') return 2;
    if (mime === 'video/vp8') return 3;
    return 4;
  };
  return codecs
    .map((codec, index) => ({ codec, index, rank: rank(codec) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.codec);
}
export function stopCapture(media) {
  for (const track of media?.getTracks() || []) { track.onended = null; track.stop(); }
}
