# SnakeDen

SnakeDen is one web app for running every machine in a homelab: apps, virtual machines, storage and notifications, on desktop and mobile. It is for people who use TrueNAS or Debian servers and want one simple place to manage them.

SnakeDen is at an early stage.

## Quick start

You need a machine with Debian or Ubuntu, a domain at Cloudflare and a GitHub account. [Set up SnakeDen](docs/setup.md) says how to prepare them. Then run this on the machine:

```bash
curl -fsSLO https://raw.githubusercontent.com/JuanDelPueblo/snakeden/main/setup.sh
sudo sh setup.sh
```

Setup asks for what it needs, and shows what it will change before it starts.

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

- [Set up SnakeDen](docs/setup.md): every step, updates and troubleshooting.
- [Example machine list](machines.example.toml): how you tell SnakeDen about your machines.
- [Backups](docs/backups.md): where they go, how to restore, and what to do when nothing of SnakeDen works.
- [Architecture](docs/architecture.md): how it works, and every setting.
- [License](LICENSE): GPL-3.0-or-later.
