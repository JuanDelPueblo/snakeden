# Waiting for machines on computers that can be ten times slower than others. lib.sh sources this file.

# The longest that anything may take, also when it always has something new to say, such as a start that
# goes round in circles.
longest_wait=2400
started_at="$(cut -d' ' -f1 /proc/uptime)"

# wait_for WHAT SECONDS SIGNS COMMAND...: repeats COMMAND until it works. SIGNS is a function that prints how far
# WHAT is. As long as that changes, the wait goes on. After SECONDS without any change, the answer is no.
wait_for() {
  local what="$1" patience="$2" signs="$3" before='' now start=$SECONDS changed=$SECONDS silence=0 next=0; shift 3
  until "$@" 2> /dev/null; do
    sleep 1
    # Looking costs a slow machine something too.
    [ "$SECONDS" -ge "$next" ] || continue
    next=$((SECONDS + 10))
    qemu_runs || fail "$what: its QEMU has ended"
    now="$("$signs" 2> /dev/null || true)"
    if [ -n "$now" ] && [ "$now" != "$before" ]; then before="$now"; changed=$SECONDS; fi
    if [ $((SECONDS - changed)) -gt "$silence" ]; then silence=$((SECONDS - changed)); fi
    if [ "$silence" -ge "$patience" ]; then echo "$what: nothing new for $silence seconds, after $((SECONDS - start)) in all" >&2; return 1; fi
    if [ $((SECONDS - start)) -ge "$longest_wait" ]; then echo "$what: still something new after $longest_wait seconds" >&2; return 1; fi
  done
  # Numbers for whoever has to choose the patience.
  if [ $((SECONDS - start)) -ge 60 ]; then echo "$what: answers after $((SECONDS - start)) seconds, and was silent for at most $silence" >&2; fi
}

# console_signs: how much the machine of vm_start has written to its console. Its disks are never quiet once it runs.
console_signs() { sudo stat --format %s "$WORK/${machine:-den}.log"; }
# guest_signs: the consoles of all virtual machines in the machine, and what their disks have read and written.
guest_signs() {
  on 'for vm in $(incus list --format csv --columns n); do incus console "$vm" --show-log 2> /dev/null | tail -c 3000; done | cksum
    awk "{ print \$3, \$7 }" /sys/block/zd*/stat'
}
# guest_consoles: their last lines.
guest_consoles() {
  on 'for vm in $(incus list --format csv --columns n); do echo "--- The console of $vm"; incus console "$vm" --show-log 2> /dev/null | tail -c 4000 | tr -d "\r" | tail -n 40; done' || true
}

qemu_runs() { local pid; pid="$(sudo cat "$WORK/pid" 2> /dev/null)" && sudo kill -0 "$pid" 2> /dev/null; }
# "return" without a number would give back the code from before in here, because this runs at the end of a script.
# qemu_crash: what the kernel of this computer, or of the machine, says about a QEMU that has crashed since the
# start of this script. Fails when there was none.
qemu_crash() {
  local crash='(qemu|/KVM).*(segfault|general protection|trap (invalid opcode|divide error))|segfault.* in qemu'
  sudo dmesg | awk -v since="$started_at" -F '[][ ]+' '$2 >= since' | grep -E "$crash" | tail -n 3 && return 0
  # Only a machine that still answers can say it.
  [ -n "${machine:-}" ] && qemu_runs && on dmesg 2> /dev/null | grep -E "$crash" | tail -n 3
}

# The exit code of a proof that has failed because QEMU itself has crashed. prove.sh starts it over then.
crashed=75
# Whatever fails first, the reason can be a QEMU that isn't there anymore.
explain_end() {
  local code="$1" crash
  [ "$code" != 0 ] || return 0
  crash="$(qemu_crash)" || return 0
  result "QEMU itself has crashed" "$(head -n 1 <<< "$crash")"
  printf '\nFAILED: QEMU itself has crashed. The kernel says:\n%s\n' "$crash" >&2
  exit "$crashed"
}
trap 'explain_end $?' EXIT
