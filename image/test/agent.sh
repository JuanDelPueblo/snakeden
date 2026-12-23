# The agent as a program for the proofs, from machine.ts. Source this after lib.sh.

# make_agent: builds it on this computer.
make_agent() {
  (cd ../.. && bun build --compile --target=bun-linux-x64-baseline image/test/machine.ts --outfile "$WORK/machine" > /dev/null)
}
# put_agent: puts it on the machine that runs.
put_agent() {
  on 'mkdir -p /root/config /var/lib/snakeden/bin; cat > /var/lib/snakeden/bin/machine && chmod 700 /var/lib/snakeden/bin/machine' < "$WORK/machine"
}
# agent COMMAND [ARGUMENTS...]: runs it like systemd runs the agent, also when
# the network goes away meanwhile, and prints what it answered.
agent() {
  local name="agent-$1-$SECONDS" limit=$((SECONDS + ${AGENT_LIMIT:-900}))
  on "systemd-run --quiet --unit $name -p StandardOutput=file:/run/$name.json -p StandardError=file:/run/$name.err /var/lib/snakeden/bin/machine $*"
  while :; do
    case "$(on systemctl is-active "$name" 2> /dev/null || true)" in
      inactive | failed) break ;;
    esac
    qemu_runs || fail "The machine is gone while the agent works: $1"
    [ "$SECONDS" -lt "$limit" ] || { on "cat /run/$name.err"; fail "The agent does not finish: $1"; }
    sleep 2
  done
  on "cat /run/$name.err" >&2
  on "cat /run/$name.json" | tee "$answers/$name.json"
}
