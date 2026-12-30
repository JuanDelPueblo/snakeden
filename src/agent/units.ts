import { firewallFile } from "./apps/foreign-firewall.ts";
import { usualFolder } from "./store.ts";

/**
 * What SnakeDen's own image brings as files of systemd. On Debian, the agent writes them itself when it
 * joins. A test compares the first one with that of the image.
 */
export const agentUnit = `[Unit]
Description=SnakeDen on this machine
Documentation=https://github.com/JuanDelPueblo/snakeden
# The file is there once the machine has joined a den. The program can replace
# itself without an update of the image, so it doesn't run from /usr.
ConditionPathExists=${usualFolder}/state.json
RequiresMountsFor=${usualFolder}
Wants=network-online.target
After=network-online.target docker.service incus.socket
StartLimitIntervalSec=0

[Service]
ExecStart=${usualFolder}/bin/snakeden agent
Restart=always
RestartSec=5
# The program ends with it when starting it again can't help.
RestartPreventExitStatus=78
RuntimeDirectory=snakeden
RuntimeDirectoryMode=0700
UMask=0077
LockPersonality=yes
RestrictRealtime=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
`;

/** Docker starts the apps before the agent runs, so the rules for their ports have to come before both. */
export const portsUnit = `[Unit]
Description=Closed ports of the apps that SnakeDen runs
ConditionPathExists=${firewallFile(usualFolder)}
RequiresMountsFor=${usualFolder}
# This one empties the whole firewall when it starts.
After=nftables.service
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft --file ${firewallFile(usualFolder)}

[Install]
WantedBy=multi-user.target
`;
