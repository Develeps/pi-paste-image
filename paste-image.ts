/**
 * paste-image extension
 *
 * Команды /img (и /paste): берут картинку из буфера обмена Windows и
 * отправляют её модели как изображение в сообщении.
 *
 * Использование:
 *   /img                 - отправить картинку без текста
 *   /img что это такое?  - отправить картинку с текстом-вопросом
 */
import { type ExtensionAPI, getPackageDir } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Папка резервных копий вставленных картинок: если image-вложение
// потеряется при доставке модели, агент дочитает картинку отсюда.
const PASTE_DIR = path.join(os.homedir(), ".pi", "agent", "tmp", "paste-images");

const require = createRequire(import.meta.url);

// Внутренние утилиты pi (mime-детект и Photon для конвертации BMP -> PNG).
// Путь вычисляется через getPackageDir() от работающей копии pi.
const distRoot = path.join(getPackageDir(), "dist");
const { detectSupportedImageMimeType } = require(path.join(distRoot, "utils", "mime.js"));
const { loadPhoton } = require(path.join(distRoot, "utils", "photon.js"));

const SUPPORTED = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/**
 * Извлекает пути к существующим картинкам из текста сообщения и убирает их из текста.
 * Поддерживает: абсолютные пути Windows (C:\... и C:/...), ~/, ./ и ../ пути,
 * как bare, так и в кавычках. Возвращает очищенный текст и найденные пути.
 */
function extractImagePaths(text: string): { cleaned: string; paths: string[] } {
	const paths: string[] = [];
	const EXT = "(?:png|jpe?g|webp|gif)";
	// Три альтернативы: путь в двойных кавычках, в одинарных, или bare-путь
	// (Windows-диск, ~/ или ./ ../ с разделителем). Расширение всегда внутри группы.
	const re = new RegExp(
		`(?:"([^"]+?\\.(?:${EXT}))"|'([^']+?\\.(?:${EXT}))|((?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.?\\\\/)[^\\s"'<>|]+?\\.(?:${EXT})))`,
		"gi",
	);
	let cleaned = text;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const p = m[1] ?? m[2] ?? m[3];
		if (!p) continue;
		try {
			if (!fs.statSync(p).isFile()) continue;
		} catch {
			continue;
		}
		if (!paths.includes(p)) paths.push(p);
	}
	if (paths.length === 0) return { cleaned: text, paths };
	// Удаляем найденные пути из текста (с возможными кавычками и пробелами вокруг)
	for (const p of paths) {
		const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		cleaned = cleaned.replace(new RegExp(`[\"']?${escaped}[\"']?\\s*`, "gi"), " ");
	}
	cleaned = cleaned.replace(/[ \t]{2,}/g, " ").replace(/ ?\n ?/g, "\n").trim();
	return { cleaned, paths };
}

async function fileImageToBase64(filePath: string): Promise<{ data: string; mimeType: string }> {
	const bytes = fs.readFileSync(filePath);
	let mimeType = detectSupportedImageMimeType(bytes) ?? null;
	let data = bytes;
	if (!mimeType || !SUPPORTED.includes(mimeType)) {
		const photon = await loadPhoton();
		if (!photon) throw new Error("конвертер изображений недоступен");
		const image = photon.PhotonImage.new_from_byteslice(bytes);
		try {
			data = image.get_bytes();
		} finally {
			image.free();
		}
		mimeType = "image/png";
	}
	return { data: Buffer.from(data).toString("base64"), mimeType };
}

async function clipboardImageToBase64(): Promise<{ data: string; mimeType: string } | null> {
	const clipboard = getNativeClipboard();
	const bytes = await clipboard.getImage();
	if (!bytes || bytes.length === 0) return null;

	let mimeType = detectSupportedImageMimeType(bytes) ?? null;
	let data = bytes;

	// Неподдерживаемый формат (например, BMP/DIB из Windows-буфера) -> PNG через Photon
	if (!mimeType || !SUPPORTED.includes(mimeType)) {
		const photon = await loadPhoton();
		if (!photon) throw new Error("конвертер изображений недоступен");
		const image = photon.PhotonImage.new_from_byteslice(bytes);
		try {
			data = image.get_bytes();
		} finally {
			image.free();
		}
		mimeType = "image/png";
	}

	const base64 = Buffer.from(data).toString("base64");
	// Резервная копия на диске: если image-вложение потеряется при доставке,
	// агент дочитает картинку отсюда.
	try {
		fs.mkdirSync(PASTE_DIR, { recursive: true });
		fs.writeFileSync(path.join(PASTE_DIR, `${Date.now()}.png`), Buffer.from(data));
	} catch {
		/* не критично */
	}
	return { data: base64, mimeType };
}

/** Картинки, вставленные через Ctrl+Shift+V: label `[imageN]` -> данные. */
const pendingImages = new Map<string, { data: string; mimeType: string }>();

export default function (pi: ExtensionAPI) {
	// Ctrl+Shift+V: вставить картинку из буфера как короткий лейбл [imageN]
	// (как в opencode). При отправке лейбл превратится в настоящее вложение.
	const pasteHandler = {
		description: "Вставить картинку из буфера обмена как [imageN]",
		handler: async (ctx: any) => {
			try {
				const image = await clipboardImageToBase64();
				if (!image) {
					ctx.ui.notify("В буфере обмена нет картинки.", "warning");
					return;
				}
				const current = ctx.ui.getEditorText?.() ?? "";
				const used = [...current.matchAll(/\[image(\d+)\]/g)].map((m) => parseInt(m[1], 10));
				const n = used.length ? Math.max(...used) + 1 : 1;
				const label = `[image${n}]`;
				pendingImages.set(label, image);
				// pasteToEditor — тот же путь вставки, что и у встроенного Ctrl+V:
				// вставляет в курсор и гарантированно рисует в редакторе.
				ctx.ui.pasteToEditor(label);
				ctx.ui.notify(`Картинка вставлена как ${label}. Отправьте сообщение.`, "info");
			} catch (error) {
				ctx.ui.notify(
				`Не удалось вставить картинку: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			}
		},
	};
	// Alt+V пробрасывается терминалом в pi сразу (проверено по логам сырых
	// последовательностей). Ctrl+Shift+V заработает после полного перезапуска
	// Windows Terminal (там unbound в settings.json).
	pi.registerShortcut("alt+v", pasteHandler);
	pi.registerShortcut("ctrl+shift+v", pasteHandler);
	// F2 — свободна и в WT (не занята по умолчанию), и в pi.
	pi.registerShortcut("f2", pasteHandler);

	const handler = async (args: string, ctx: any) => {
		try {
			const image = await clipboardImageToBase64();
			if (!image) {
				ctx.ui.notify("В буфере обмена нет картинки. Скопируйте изображение и повторите.", "warning");
				return;
			}
			const text = args?.trim() || "Посмотри прикреплённую картинку и ответь на неё.";
			// Дожидаемся завершения текущего хода, если агент занят
			await ctx.waitForIdle();
			pi.sendUserMessage([
				{ type: "text", text },
				{ type: "image", data: image.data, mimeType: image.mimeType },
			]);
			ctx.ui.notify("Картинка отправлена модели.", "info");
		} catch (error) {
			ctx.ui.notify(
				`Не удалось вставить картинку: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		}
	};

	pi.registerCommand("img", {
		description: "Отправить картинку из буфера обмена модели (/img [текст])",
		handler,
	});

	pi.registerCommand("paste", {
		description: "То же, что /img: вставить картинку из буфера (/paste [текст])",
		handler,
	});

	// Как в opencode: вставленные пути картинок (Ctrl+V, @путь, перетаскивание)
	// при отправке превращаются в настоящие image-вложения, а из текста убираются.
	pi.on("input", async (event) => {
		if (event.source === "extension") return { action: "continue" };
		if (!event.text) return { action: "continue" };
		const { cleaned: pathCleaned, paths } = extractImagePaths(event.text);

		// Лейблы [imageN], вставленные через Ctrl+Shift+V
		const attached = [...(event.images ?? [])];
		let cleaned = pathCleaned;
		let hadLabels = false;
		for (const m of event.text.matchAll(/\[image(\d+)\]/g)) {
			const img = pendingImages.get(m[0]);
			if (img) {
				attached.push({ type: "image", data: img.data, mimeType: img.mimeType });
				pendingImages.delete(m[0]);
				cleaned = cleaned.replace(m[0], " ");
				hadLabels = true;
			}
		}

		if (paths.length === 0 && !hadLabels) return { action: "continue" };
		try {
			const fileImages = await Promise.all(paths.map((p) => fileImageToBase64(p)));
			const images = [...attached, ...fileImages.map((img) => ({ type: "image" as const, ...img }))];
			const text = cleaned.replace(/[ \t]{2,}/g, " ").trim();
			return { action: "transform", text: text || "Посмотри прикреплённые картинки.", images };
		} catch {
			return { action: "continue" };
		}
	});
}