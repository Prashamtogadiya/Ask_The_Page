// Images attached to a question: pasted (Ctrl+V, e.g. a snip of part of the screen), dropped on the panel, or
// chosen with the upload button. Each is prepared here before it's shown or sent: decoded, scaled down, and
// re-encoded as JPEG, which also drops whatever metadata the file carried (a phone photo's GPS position, the
// camera, the time). Images are sent with one question only and never stored (here or on the backend).

export const MAX_IMAGES = 3; // per question: the vision model's limit (Groq qwen3.8-27b)
export const MAX_SIDE = 1600; // px: plenty for reading charts and text; the model scales images down anyway
export const MAX_BYTES = 1_200_000; // per image once prepared: three stay well inside a request's limits
export const MAX_FILE_BYTES = 25_000_000; // a bigger file isn't read at all
// what the upload button offers; anything else that's an image is still tried (and refused if it can't be read)
export const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';

export class ImageError extends Error {}

/** The size to draw at: the long side at most `max`, aspect kept, never upscaled. */
export function fitWithin(width: number, height: number, max = MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Bytes encoded by a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

/** Why a file can't be attached, before reading it; null when it may be. */
export function fileProblem(file: { type: string; size: number }): string | null {
  if (!file.type.startsWith('image/')) return 'Only images can be attached.';
  // SVG is a document that can carry scripts and links, not a picture to read: never decoded here
  if (file.type === 'image/svg+xml') return "SVG images can't be attached. Try a PNG or JPEG.";
  if (file.size > MAX_FILE_BYTES) return 'That image is too large (over 25 MB).';
  if (file.size === 0) return 'That image is empty.';
  return null;
}

/** The images in a paste. Text wins: copying cells from Excel or Word puts both text and a picture of them on the
 *  clipboard, and the user meant the text. A copied image or a screen snip comes without text. */
export function imagesInPaste(data: Pick<DataTransfer, 'getData' | 'files'>): File[] {
  if (data.getData('text/plain').trim()) return [];
  return [...data.files].filter((f) => f.type.startsWith('image/'));
}

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });

/** Decode, scale down and re-encode an image file as a JPEG data URL under MAX_BYTES. Throws ImageError with a
 *  message for the user. GIFs give their first frame; transparent areas become white (JPEG has no alpha). */
export async function prepareImage(file: Blob): Promise<string> {
  const problem = fileProblem(file);
  if (problem) throw new ImageError(problem);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ImageError("This image couldn't be read. Try a PNG or JPEG.");
  }
  try {
    for (const side of [MAX_SIDE, 1200, 900]) {
      const { width, height } = fitWithin(bitmap.width, bitmap.height, side);
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new ImageError("This image couldn't be read. Try a PNG or JPEG.");
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
      for (const quality of [0.85, 0.7, 0.55]) {
        const out = await toDataUrl(await canvas.convertToBlob({ type: 'image/jpeg', quality }));
        if (dataUrlBytes(out) <= MAX_BYTES) return out;
      }
    }
  } catch (e) {
    if (e instanceof ImageError) throw e;
    throw new ImageError("This image couldn't be read. Try a PNG or JPEG.");
  } finally {
    bitmap.close();
  }
  throw new ImageError('That image is too detailed to send. Try a smaller crop.');
}
