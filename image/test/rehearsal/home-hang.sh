# For now only: why TrueNAS stops answering when somebody changes permissions right after its start.
look_inside() {
  VM_USER=truenas_admin on 'sudo bash -s' <<'IN'
pid="$(systemctl show -P MainPID middlewared)"
echo "--- middlewared $pid"; uptime; free -m
/root/py-spy dump --pid "$pid" 2>&1 | grep -v "^ *Thread\|queue.py\|_bootstrap\|QueueListener\|threading.py" | head -150
echo '--- waiting in the kernel'; ps -eLo pid,tid,stat,wchan:32,comm | awk '$3 ~ /D/' | head -30
for t in /proc/$pid/task/*; do s="$(cat $t/stack 2>/dev/null)"; case "$s" in *futex*|*epoll*|'') ;; *) echo "$t $(cat $t/comm)"; echo "$s" | head -12;; esac; done | head -80
echo '--- log'; tail -n 25 /var/log/middlewared.log; dmesg | tail -20; ps aux --sort=-%cpu | head -8
IN
}
hang() {
  pip download --quiet --only-binary=:all: --no-deps --dest "$WORK/pyspy" py-spy; (cd "$WORK/pyspy"; unzip -oq ./*.whl)
  local round bad try
  tn_start home $boot $pools; tn_wait
  VM_USER=truenas_admin on 'sudo tee /root/py-spy > /dev/null; sudo chmod 755 /root/py-spy; sudo /root/py-spy --version' < "$(find "$WORK/pyspy" -name py-spy -type f | head -1)"
  tn_stop
  for round in $(seq 14); do
    tn_start home $boot $pools; tn_wait
    bad=0
    for name in media projects home media projects home; do
      if ! VM_USER=truenas_admin on "sudo timeout 60 midclt call --job filesystem.setperm '{\"path\": \"/mnt/terra/$name\", \"mode\": \"775\", \"uid\": 1000, \"gid\": 100, \"options\": {\"stripacl\": true, \"recursive\": true, \"traverse\": true}}'" > /dev/null 2> "$WORK/hang-error"; then
        echo "HANG round $round, $name: $(tail -1 "$WORK/hang-error")"; bad=$((bad + 1)); look_inside; break
      fi
    done
    vm_answers && echo "HANG round $round ends with $bad, the VM answers" || { echo "HANG round $round ends with $bad, the VM does not answer"; look_inside; }
    tn_stop
  done
}
