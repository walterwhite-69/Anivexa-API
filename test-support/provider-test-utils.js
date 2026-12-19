const IGNORED_SUBTREE_KEYS = /thumbnail|storyboard|chapter|download|poster|cover|logo|skip|intro|outro/i;
const URL_KEYS = new Set(["url", "file", "src", "href", "link", "stream_url", "streamurl", "hls", "dash", "embed", "embedurl"]);
const isUrlReference = (value) => typeof value === "string" && /^(?:https?:\/\/|\/|\.\.?\/)/i.test(value);

export function collectSubtitleTracks(value) {
  const tracks = [];
  const seen = new Set();

  function visit(item, inSubtitleContext = false) {
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry, inSubtitleContext);
      return;
    }
    if (typeof item === "string") {
      if (inSubtitleContext && isUrlReference(item) && !seen.has(item)) {
        seen.add(item);
        tracks.push({ url: item, label: "", language: "", format: "", isDefault: false });
      }
      return;
    }
    if (!item || typeof item !== "object") return;

    const subtitleContext = inSubtitleContext || /subtitle|caption/i.test(String(item.kind ?? item.type ?? ""));
    if (subtitleContext) {
      // The Electron client only turns `url` and `file` into selectable tracks.
      // Do not mistake embeds, thumbnails, or descriptive records for captions.
      const url = [item.url, item.file].find(isUrlReference);
      const key = url ?? `${item.label ?? item.title ?? item.name}:${item.srclang ?? item.language ?? item.lang}:${item.format ?? item.type}`;
      if (url && !seen.has(key)) {
        seen.add(key);
        const declaredFormat = String(item.format ?? item.type ?? item.mimeType ?? "");
        tracks.push({
          url,
          label: String(item.label ?? item.title ?? item.name ?? ""),
          language: String(item.srclang ?? item.language ?? item.lang ?? item.languageCode ?? ""),
          format: declaredFormat || inferSubtitleFormat(url),
          isDefault: Boolean(item.default ?? item.defaultTrack),
        });
      }
    }

    for (const [key, child] of Object.entries(item)) {
      if (/thumbnail|storyboard/i.test(key)) continue;
      visit(child, subtitleContext || /subtitle|caption/i.test(key));
    }
  }

  visit(value);
  return tracks;
}

export function collectSourceUrls(value) {
  const urls = [];
  const seen = new Set();
  function visit(item, key = "") {
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry, key);
      return;
    }
    if (typeof item === "string") {
      if (URL_KEYS.has(key.toLowerCase()) && !seen.has(item)) {
        seen.add(item);
        urls.push(item);
      }
      return;
    }
    if (!item || typeof item !== "object") return;
    for (const [childKey, child] of Object.entries(item)) {
      if (IGNORED_SUBTREE_KEYS.test(childKey) || /subtitle|caption/i.test(childKey)) continue;
      visit(child, childKey);
    }
  }
  visit(value);
  return urls;
}

export function collectAudioTracks(value) {
  const tracks = [];
  function visit(item, key = "") {
    if (Array.isArray(item)) {
      if (/audio.?tracks?/i.test(key)) {
        for (const track of item) {
          if (!track || typeof track !== "object") continue;
          tracks.push({
            label: String(track.label ?? track.name ?? track.title ?? ""),
            language: String(track.language ?? track.lang ?? track.languageCode ?? ""),
            codec: String(track.codec ?? track.format ?? ""),
          });
        }
      } else {
        for (const entry of item) visit(entry, key);
      }
      return;
    }
    if (!item || typeof item !== "object") return;
    for (const [childKey, child] of Object.entries(item)) visit(child, childKey);
  }
  visit(value);
  return tracks;
}

export function validateReferenceUrl(value, origin) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value, origin);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function displayUrl(value, origin) {
  if (typeof value !== "string" || !value.trim()) return "URL unavailable";
  try {
    const url = new URL(value, origin);
    if (!["http:", "https:"].includes(url.protocol)) return "unsupported URL";
    if (url.origin === new URL(origin).origin) return `[in-process API route] ${url.pathname}`;
    const safePath = url.pathname.split("/").map((segment) => {
      if (segment.length >= 20 && /^[A-Za-z0-9._~=-]+$/.test(segment)) return "[redacted]";
      return segment;
    }).join("/");
    return `${url.origin}${safePath}`;
  } catch {
    return "invalid URL";
  }
}

function inferSubtitleFormat(url) {
  if (typeof url !== "string") return "";
  try {
    const extension = new URL(url, "https://anivexa.test").pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    return ["vtt", "srt", "ass", "ssa", "sup", "ttml"].includes(extension) ? extension : "";
  } catch {
    return "";
  }
}

function displayValue(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(displayValue).filter(Boolean).join(", ");
  if (value && typeof value === "object") return String(value.language ?? value.name ?? value.label ?? value.code ?? "");
  return "";
}

function inferType(stream, urls) {
  const declared = displayValue(stream?.type ?? stream?.format ?? stream?.mimeType);
  if (declared) return declared;
  for (const value of urls) {
    try {
      const path = new URL(value).pathname.toLowerCase();
      if (path.endsWith(".m3u8")) return "HLS / m3u8";
      if (path.endsWith(".mpd")) return "DASH / MPD";
      if (/\.(mp4|m4v|webm|mkv|ts)$/.test(path)) return "direct media";
    } catch {}
  }
  return "type unavailable";
}

export function describeStreamServer(stream, index, origin) {
  const value = stream && typeof stream === "object" ? stream : {};
  const urls = collectSourceUrls(value);
  const audio = displayValue(value.audio ?? value.language ?? value.languageCode ?? value.audioTrack);
  const name = displayValue(value.server ?? value.serverName ?? value.name ?? value.label) || `server ${index + 1}`;
  return {
    name,
    type: inferType(value, urls),
    audio,
    active: Boolean(value.isActive ?? value.active ?? false),
    priority: value.priority ?? null,
    urls: urls.map((url) => ({ ok: validateReferenceUrl(url, origin), display: displayUrl(url, origin) })),
  };
}
