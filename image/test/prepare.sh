#!/bin/bash
# Prepares a runner for the proofs: programs, KVM and a registry with all images.
set -euo pipefail
sudo apt-get update -q
sudo apt-get install -q -y --no-install-recommends qemu-system-x86 qemu-utils ovmf podman skopeo cloud-image-utils
ls -l /dev/kvm
# How fast the proofs are depends on it most.
lscpu | grep -E '^(Model name|CPU\(s\)|Hypervisor vendor)'
mkdir -p registry
for part in artifacts/registry-*/registry.tar; do
  sudo tar --extract --file "$part"
  sudo rm "$part"
done
sudo podman run --detach --name registry --network host --volume "$PWD/registry:/var/lib/registry" \
  mirror.gcr.io/library/registry@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04
curl -fsS --retry 10 --retry-connrefused http://localhost:5000/v2/snakeden-os/tags/list
df -h /
