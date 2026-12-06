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
import { pathToFileURL } from "node:url";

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

async function clipboardImageToBase64(): Promise<{ data: string; mimeType: string; file: string } | null> {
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
	// агент дочитает картинку отсюда. Путь также используется для кликабельной ссылки.
	let file = "";
	try {
		fs.mkdirSync(PASTE_DIR, { recursive: true });
		file = path.join(PASTE_DIR, `${Date.now()}.png`);
		fs.writeFileSync(file, Buffer.from(data));
	} catch {
		/* не критично */
	}
	return { data: base64, mimeType, file };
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
				ctx.ui.pasteToEditor(`${label} `);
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
	// F1 — свободна и в WT (не занята по умолчанию), и в pi.
	pi.registerShortcut("f1", pasteHandler);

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
		// Обработка тоже для extension-сообщений (голосовой ввод с метками [imageN]
		// из поля ввода) — конвертация срабатывает только если метка реально есть
		// в pendingImages или путь реально указывает на картинку.
		if (!event.text) return { action: "continue" };
		const { paths } = extractImagePaths(event.text);

		const attached = [...(event.images ?? [])];
		let cleaned = event.text;
		let hadImages = false;
		// Лейблы [imageN] (F2/Alt+V/Ctrl+Shift+V) остаются в тексте как
		// кликабельные цветные markdown-ссылки на файл картинки.
		let maxLabel = 0;
		for (const m of cleaned.matchAll(/\[image(\d+)\]/g)) {
			maxLabel = Math.max(maxLabel, parseInt(m[1], 10));
			const img = pendingImages.get(m[0]);
			if (img) {
				attached.push({ type: "image", data: img.data, mimeType: img.mimeType });
				if (img.file) {
					// Чистый markdown-линк без экранирования: в чате виден только
					// короткий лейбл (цветной, кликабельный), URL скрыт внутри.
					cleaned = cleaned.replace(
						m[0],
						`[${m[0].slice(1, -1)}](${pathToFileURL(img.file).href})`,
					);
				}
				pendingImages.delete(m[0]);
				hadImages = true;
			}
		}
		// Пути к картинкам (перетаскивание, вставка) заменяем на кликабельные чипы [imageN]
		for (const p of paths) {
			maxLabel += 1;
			const fileImage = await fileImageToBase64(p);
			attached.push({ type: "image", data: fileImage.data, mimeType: fileImage.mimeType });
			const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			cleaned = cleaned.replace(
				new RegExp(`["']?${escaped}["']?\\s*`, "gi"),
				`[image${maxLabel}](${pathToFileURL(p).href})`,
			);
			hadImages = true;
		}

		if (!hadImages && paths.length === 0) return { action: "continue" };
		const text = cleaned.replace(/[ \t]{2,}/g, " ").trim();
		return { action: "transform", text: text || "Посмотри прикреплённые картинки.", images: attached };
	});
}