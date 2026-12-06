# pi-paste-image

Расширение для [pi coding agent](https://github.com/earendil-works/pi-coding-agent): вставка картинок в чат как в opencode.

## Возможности

- **`Ctrl+Shift+V`** — вставить картинку из буфера обмена как компактный лейбл `[image1]`, `[image2]`… (не длинный путь к временному файлу). При отправке лейблы превращаются в настоящие image-вложения, а из текста убираются.
- **Пути картинок в сообщении** (перетаскивание, `C:\Temp\...png`, пути в кавычках) — автоматически превращаются в вложения при отправке.
- **`/img [текст]`** (алиас `/paste`) — отправить картинку из буфера сразу, с текстом-вопросом.
- Конвертация BMP/DIB (формат буфера Windows) в PNG через Photon.

## Установка

```bash
mkdir -p ~/.pi/agent/extensions
cp paste-image.ts ~/.pi/agent/extensions/
```

Отключите встроенную вставку, чтобы она не вставляла полные пути
(`~/.pi/agent/keybindings.json`):

```json
{ "app.clipboard.pasteImage": [] }
```

Зарегистрируйте `Ctrl+Shift+V` в терминале как «unbound» (Windows Terminal),
чтобы он пробрасывался в приложение:

```json
"actions": [{ "command": "unbound", "keys": "ctrl+shift+v" }]
```

Затем `/reload` в pi.

## Лицензия

MIT
