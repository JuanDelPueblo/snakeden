# What the owner does in the web app in the weeks after the day, against the same pretended internet. Source
# this file after world.sh. It uses the functions of rehearse-vps.sh.

# in_config FILE TEXT: whether the config repo at GitHub has this now.
in_config() { git --git-dir "$in_git" show "main:cloud/$1" | grep -qF -- "$2"; }
# look_for_versions: the button on the page of all apps.
look_for_versions() { den /api/apps/check-updates --max-time 60 --data '{}' > /dev/null; }
# offer APP VERSION: a filter for what the den says about this version.
offer() { printf '.apps[] | select(.id == "cloud/%s") | .updates[]? | select(any(.changes[]; .to == "%s"))' "$1" "$2"; }
# accept APP VERSION: waits until the den offers it, and prints what a press on the button sends.
accept() {
  look_for_versions
  den_shows "$(offer "$1" "$2") | .problem == null" >&2
  den_state | jq -c "$(offer "$1" "$2") | {id: \"cloud/$1\", action: \"update\", update: {id, commit}}"
}
# by_itself: a filter for the updates of the app that nobody has asked for.
by_itself='[.operations[] | select(.target.id == "cloud/notes" and .action == "update" and .automatic)]'
notes_run() { [ "$(visit notes.example.org/api/about | jq .version)" = "$1" ]; }

app_updates() {
  say "A new version of an app comes out, and the owner agrees to it"
  local body end
  publish_notes v1.1.0 2
  body="$(accept notes v1.1.0)"
  timed "Update of an app from the den" den_does /api/apps/action "$body"
  notes_run 2 || fail "The new version does not run"
  in_config notes/compose.yaml 'pretend-notes:v1.1.0' || fail "Git has another version"
  notes --data 'after the update' > /dev/null; expected+=('after the update')

  say "One that breaks the database and then doesn't start"
  publish_notes v1.2.0 3 broken
  body="$(accept notes v1.2.0)"; end="$(den_ends /api/apps/action "$body")"
  [ "$(jq -r .status <<< "$end")" = failed ] || fail "A broken version counts as good: $end"
  notes_run 2 || fail "The version before is not back"
  in_config notes/compose.yaml 'pretend-notes:v1.1.0' || fail "Git still has the broken version"
  notes_are "${expected[@]}"
  den_shows "$(offer notes v1.2.0) | .failedBefore"
}
automatic_updates() {
  say "The owner lets the app update itself"
  local file limit count
  file="$(den '/api/apps/settings?id=cloud/notes' | jq -c '.files[] | select(.path | endswith("/app.toml"))')"
  den_does /api/apps/settings "$(jq -c '{id: "cloud/notes", files: [{file, seen: .version, text: (.text | sub("\"ask\""; "\"auto\""))}]}' <<< "$file")"
  in_config notes/app.toml 'updates = "auto"' || fail "Git does not have the new setting"
  den_shows '.apps[] | select(.id == "cloud/notes") | .updatesItself'
  # The den looks every 30 seconds.
  sleep 70
  den_shows "$by_itself | length == 0"
  notes_run 2 || fail "The broken version was installed again"

  say "The next version comes out, and nobody does anything"
  publish_notes v1.2.1 4; look_for_versions
  den_shows "$by_itself | any(.status == \"succeeded\")" 300
  notes_run 4 || fail "The app has not updated itself"
  in_config notes/compose.yaml 'pretend-notes:v1.2.1' || fail "Git has another version"
  notes_are "${expected[@]}"

  say "A broken one comes out"
  publish_notes v1.2.2 5 broken; look_for_versions
  den_shows "$by_itself | any(.status == \"failed\")" 300
  notes_run 4 || fail "The version before is not back"
  in_config notes/compose.yaml 'pretend-notes:v1.2.1' || fail "Git still has the broken version"
  notes_are "${expected[@]}"
  message_is_there "Couldn't update Notes to v1.2.2"
  look_for_versions; sleep 70
  count="$(den_state | jq "$by_itself | length")"
  [ "$count" = 2 ] || fail "The app has updated itself $count times"
  den_shows "$(offer notes v1.2.2) | .failedBefore"
  notes_run 4 || fail "The broken version was installed again"
  version=4
}
# publish_den VERSION LINES: another version of the den.
publish_den() {
  printf 'FROM %s/snakeden:0.1.1\nLABEL org.opencontainers.image.version=%s\n%s\n' "$registry" "$1" "$2" | sudo docker build --quiet --tag "$registry/snakeden:$1" - > /dev/null
  sudo docker push --quiet "$registry/snakeden:$1"
}
den_runs() { on docker inspect --format '{{.Config.Image}}' snakeden-snakeden-1 | grep -q "/snakeden:$1@sha256:"; }
den_updates_itself() {
  say "A new version of SnakeDen, installed by itself"
  local body end start
  publish_den 0.1.2 ''
  body="$(accept snakeden 0.1.2)"
  timed "Update of the den" den_does /api/apps/action "$body"
  den_runs 0.1.2 || fail "The new den does not run"
  in_config snakeden/compose.yaml 'snakeden:0.1.2@sha256:' || fail "Git has another den"

  say "One that doesn't start"
  publish_den 0.1.3 'ENTRYPOINT ["false"]'
  body="$(accept snakeden 0.1.3)"; start=$SECONDS
  end="$(den_ends /api/apps/action "$body")"
  [ "$(jq -r .status <<< "$end")" = failed ] || fail "A broken den counts as good: $end"
  result "Broken den taken back" "$((SECONDS - start)) seconds"
  den_runs 0.1.2 || fail "The den before is not back"
  in_config snakeden/compose.yaml 'snakeden:0.1.2@sha256:' || fail "Git still has the broken den"
}
topic() {
  say "The owner adds a topic of ntfy"
  # Nobody follows it yet.
  visit ntfy.example.org/films --fail -H "Authorization: Bearer $radarr_token" --data 'Too early' > /dev/null
  den /api/notifications/topics --data '{"name":"films"}' | jq -e '[.topics[].name] == ["apps", "films"]' > /dev/null || fail "The den has other topics"
  message "A message in the new topic" films
  den /api/notifications | jq -e 'any(.notifications[]; .source == "topic:films" and .text == "A message in the new topic")' > /dev/null || fail "The message has another source"
}
tidied() { on 'wc -l < /var/lib/snakeden/apps/notes/tidied'; }
automation() {
  say "The owner adds an automation"
  local at
  # In the time zone of the machine.
  at="$(on 'date -d "+3 minutes" "+%-M %-H"')"
  den_does /api/automations/save "$(jq -nc --arg at "$at * * *" '{
    app: "cloud/notes", name: "Tidy up", when: {by: "schedule", schedule: $at},
    work: {kind: "command", part: "notes", command: "echo Everything is tidy | tee -a /data/tidied"}
  }')"
  local one='.automations[] | select(.shortName == "Tidy up")'
  den_shows "$one | .nextRunAt != null"
  den_shows "$one | .lastRun.succeeded" 330
  [ "$(tidied)" = 1 ] || fail "The automation ran $(tidied) times"
  result "An automation ran at" "$(den_state | jq -r "$one | .lastRun.startedAt // .lastRun.at"), wanted at $at"

  say "And runs it by hand"
  local id; id="$(den_state | jq -r "$one | .id")"
  den_does /api/automations/run "$(jq -nc --arg id "$id" '{$id}')"
  [ "$(tidied)" = 2 ] || fail "The automation did not run by hand"
  den "/api/automations/log?id=$id" | jq -e 'any(.lines[]; .text | contains("Everything is tidy"))' > /dev/null || fail "The run has no log"
}
only_what_the_token_may() {
  # The den never asks GitHub for anything that needs another permission.
  if grep -E 'api\.github\.com/repos/[^ ]+/(pulls|actions|statuses|check-runs|check-suites)' "$WORK/world.log"; then fail "The den asks for more than its token may do"; fi
}
weeks() {
  timed "Updates that the owner agrees to" app_updates
  timed "Updates without a question" automatic_updates
  timed "Updates of the den" den_updates_itself
  timed "A topic" topic
  timed "An automation" automation
  only_what_the_token_may
}
# weeks_are_back: what has to be there on a new disk, after a restore.
weeks_are_back() {
  message "A message in the new topic after the restore" films
  den_shows '.automations[] | select(.shortName == "Tidy up") | .nextRunAt != null'
  [ "$(tidied)" -ge 2 ] || fail "What the automation wrote is gone"
  den_runs 0.1.2 || fail "Another den runs"
  den_shows '.apps[] | select(.id == "cloud/notes") | .updatesItself'
}
