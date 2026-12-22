# SnakeDen

SnakeDen is one web app for running every machine in a homelab: apps, virtual machines, storage and notifications, on desktop and mobile. It is for people who use TrueNAS or Debian servers and want one simple place to manage them.

SnakeDen is at an early stage. There is no version to install yet.

## Quick start for development

You need [Bun](https://bun.com) 1.5 or later.

```bash
git clone https://github.com/JuanDelPueblo/snakeden.git
cd snakeden
bun install
bun test
```

## More

- [Example machine list](machines.example.toml): how you tell SnakeDen about your machines.
- [License](LICENSE): GPL-3.0-or-later.
