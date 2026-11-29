---
name: web-design-guidelines
description: Review UI code for Web Interface Guidelines compliance. Use when asked to "review my UI", "check accessibility", "audit design", "review UX", or "check my site against best practices".
metadata:
  author: vercel
  version: "1.0.0"
  argument-hint: <file-or-pattern>
---

# Web Interface Guidelines

Review files for compliance with Web Interface Guidelines.

> Изменено для офлайн-работы: оригинал скачивал правила из интернета при каждом
> запуске. Здесь правила лежат файлом `guidelines.md` рядом — снимок
> `vercel-labs/web-interface-guidelines` (`command.md`, коммит 434b7f9), лицензия MIT в
> `LICENSE`. Обновление — заменой файла отдельным PR после чтения изменений.

## How It Works

1. Read the guidelines from `guidelines.md` in this skill's folder
2. Read the specified files (or prompt user for files/pattern)
3. Check against all rules in the guidelines
4. Output findings in the terse `file:line` format

## Usage

When a user provides a file or pattern argument:

1. Read `guidelines.md` from this skill's folder
2. Read the specified files
3. Apply all rules from the guidelines
4. Output findings using the format specified in the guidelines

Do not fetch the guidelines from the network.

If no files specified, ask the user which files to review.

## In this project

Окно — React + TypeScript в `app/src/renderer/src`, стили — `app/src/renderer/src/styles`, страница входа и веб-сборка — `app/src/web`. Проверяй исходники, а не сборку. Советы для Next.js (`next/image`, `<Link>`) здесь не применяются. Правило `.claude/rules/mockups.md` главнее: находка скилла не повод менять действующий дизайн. Если находка требует отступить от дизайна или мокапа, это вопрос владельцу.
