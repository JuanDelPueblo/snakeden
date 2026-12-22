# SnakeDen

SnakeDen is one web app for running every machine in a homelab: apps, virtual machines, storage and notifications, on desktop and mobile. It is for people who use TrueNAS or Debian servers and want one simple place to manage them.

SnakeDen is at an early stage. There is no version to install yet.

## Quick start for development

You need [Bun](https://bun.com) 1.5 or later.

```bash
git clone https://github.com/JuanDelPueblo/snakeden.git
cd snakeden
bun install
bun dev
```

Open http://localhost:4400 and log in with the password `snakeden`. It shows a pretend homelab, so you can try everything.

## More

- [Example machine list](machines.example.toml): how you tell SnakeDen about your machines.
- [Architecture](docs/architecture.md): how it works, and every setting.
- [License](LICENSE): GPL-3.0-or-later.
