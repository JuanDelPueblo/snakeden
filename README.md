# SnakeDen

SnakeDen runs homelab servers. You use it through one web app, on desktop and mobile: apps, virtual machines, storage, updates and notifications of every server in one place. It's an operating system of its own, and it can also run the apps of a server with Debian or TrueNAS.

The operating system isn't ready to be installed yet. You can try the app with a pretend homelab, also [as a page without a server](docs/interface.md#the-demo). [Setting up SnakeDen](docs/setup.md) shows how the first machine will be set up.

## Quick start for development

You need [Bun](https://bun.com) 1.5 or later.

```bash
git clone https://github.com/JuanDelPueblo/snakeden.git
cd snakeden
bun install
bun dev
```

Open http://localhost:4400 and log in with the password `snakeden`.

## More

- [Backups](docs/backups.md): where they go, how to restore, and what to do when nothing of SnakeDen works.
- [Architecture](docs/architecture.md): how it works, and every setting.
- [SnakeDen on Debian](docs/debian.md) and [on TrueNAS](docs/truenas.md): apps on a server that you have already.
- [Setting up SnakeDen](docs/setup.md): from a new machine to SnakeDen in your browser.
- [Installing apps](docs/installing.md): from the catalog, or from a Compose file.
- [A login and DNS for your apps](docs/services.md): who can open an app, and how its name works at home.
- [Automations](docs/automations.md): what apps do at night, and images that a machine builds itself.
- [Writing a template](docs/templates.md): how an app gets into the catalog.
- [Machines](docs/machines.md): the program on each server, and how a server joins.
- [A den at home](docs/home-den.md): a second den that works at home while the first one is away.
- [The command line](docs/command-line.md): what you can do in a terminal, on a server itself and from another computer.
- [System image](docs/system-image.md): the system that the servers run.
- [Interface](docs/interface.md): how the app is built.
- [License](LICENSE): GPL-3.0-or-later.
