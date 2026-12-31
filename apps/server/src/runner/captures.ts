/** The pictures the AI takes of the running product, brought from the machine to the person who decides. */
import { pictureType } from "../pictures.js";
import type { StepContext } from "./executor.js";

const EDGE = 1600;
const BYTES = 5_000_000;

/** Keeps a picture taken inside `dir`; null (with a line in the log) when it is not there or not a picture. */
export async function keepShot(ctx: StepContext, dir: string, file: string, title: string): Promise<string | null> {
  if (!file.trim() || !ctx.keepCapture) return null;
  const path = ctx.path.isAbsolute(file) ? ctx.path.normalize(file) : ctx.path.join(dir, file);
  const rel = ctx.path.relative(dir, path);
  try {
    if (rel.startsWith("..") || ctx.path.isAbsolute(rel)) throw new Error("fora da pasta do passo");
    const r = await ctx.machine.call("read_file", { path, encoding: "base64", maxBytes: 20 * 1024 * 1024, maxImageEdge: EDGE }, { signal: ctx.signal });
    const data = Buffer.from(r.content, "base64");
    const mime = pictureType(data);
    if (!mime) throw new Error("não é uma imagem");
    if (data.length > BYTES) throw new Error("grande demais");
    return await ctx.keepCapture({ title: title.slice(0, 200), mime, data });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.emit("log", `captura não guardada (${file.slice(0, 200)}): ${(e as Error).message.slice(0, 200)}`);
    return null;
  }
}
