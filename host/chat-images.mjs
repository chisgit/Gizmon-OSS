// Native Claude Code image blocks. No disk paths, no image payloads in logs or Stack.
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REQUEST_BYTES = Math.ceil(MAX_TOTAL_IMAGE_BYTES / 3) * 4 + 384 * 1024;
const signatures = {
  "image/png": b => b.length >= 24 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
  "image/jpeg": b => b.length >= 4 && b[0] === 255 && b[1] === 216 && b[2] === 255,
  "image/webp": b => b.length >= 16 && b.toString("ascii",0,4) === "RIFF" && b.toString("ascii",8,12) === "WEBP"
};
export async function boundedChatJson(request, maxBytes = MAX_REQUEST_BYTES) {
  const declared = Number(request.headers.get("content-length"));
  if (declared > maxBytes) throw new RangeError("Message or images are too large.");
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new RangeError("Message or images are too large."); }
      chunks.push(Buffer.from(value));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
  } finally { reader.releaseLock(); }
}
export function validChatImages(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw new RangeError("Attach up to three images.");
  let total = 0;
  return value.map(image => {
    const {mediaType,data} = image ?? {};
    if (typeof mediaType !== "string" || !Object.hasOwn(signatures,mediaType) || typeof data !== "string"
      || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
      || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
      throw new RangeError("Choose a PNG, JPEG or WebP image (up to 5 MB each).");
    const bytes = Buffer.from(data,"base64");
    total += bytes.length;
    if (bytes.length > MAX_IMAGE_BYTES || total > MAX_TOTAL_IMAGE_BYTES || bytes.toString("base64") !== data || !signatures[mediaType](bytes))
      throw new RangeError("Images must be valid PNG, JPEG or WebP, up to 5 MB each and 10 MB total.");
    return {mediaType,data};
  });
}
export function nativeImageContent(prompt,images) {
  return [
    {type:"text",text:prompt},
    ...images.map(({mediaType,data})=>({type:"image",source:{type:"base64",media_type:mediaType,data}}))
  ];
}
export function nativeImageInput(prompt,images) {
  return JSON.stringify({type:"user",message:{role:"user",content:nativeImageContent(prompt,images)}}) + "\n";
}
export function nativeImageResult(stdout) {
  const results = stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line)).filter(data=>data.type==="result");
  if (results.length !== 1) throw Error("Claude did not return one final result.");
  return results[0];
}
