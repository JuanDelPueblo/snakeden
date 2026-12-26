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
# by_itself: a filter for the updates of the other app, which nobody has asked for.
by_itself='[.operations[] | select(.target.id == "cloud/films" and .action == "update" and .automatic)]'
# films_run VERSION: whether it runs, with the data that only good versions have written.
films_run() { on docker exec films-films-1 wget -q -O - http://127.0.0.1:8080/api/about | tee "$answers/films.json" | jq -e --argjson version "$1" '.version == $version and all(.starts[]; . != 3)' > /dev/null; }
# build_notes: the button at the build. The machine would look by itself within 15 minutes.
build_notes() { timed "A build of Notes" den_does /api/automations/run '{"id":"cloud/notes/build"}'; }
notes_run() { [ "$(visit notes.example.org/api/about | jq .version)" = "$1" ]; }

app_updates() {
  say "A new version of an app comes out, and the owner agrees to it"
  local body end
  release_notes v1.1.0 2; build_notes
  body="$(accept notes v1.1.0)"
  timed "Update of an app from the den" den_does /api/apps/action "$body"
  notes_run 2 || fail "The new version does not run"
  in_config notes/compose.yaml 'local/notes:v1.1.0' || fail "Git has another version"
  notes --data 'after the update' > /dev/null; expected+=('after the update')

  say "One that breaks the database and then doesn't start"
  release_notes v1.2.0 3 broken; build_notes
  body="$(accept notes v1.2.0)"; end="$(den_ends /api/apps/action "$body")"
  [ "$(jq -r .status <<< "$end")" = failed ] || fail "A broken version counts as good: $end"
  notes_run 2 || fail "The version before is not back"
  in_config notes/compose.yaml 'local/notes:v1.1.0' || fail "Git still has the broken version"
  notes_are "${expected[@]}"
  message_is_there "Couldn't update Notes to v1.2.0. Previous app state restored"
  den_shows "$(offer notes v1.2.0) | .failedBefore"
  version=2
}
automatic_updates() {
  say "A new version of an app that updates itself comes out"
  publish_films v1.1.0 2; look_for_versions
  den_shows "$by_itself | any(.status == \"succeeded\")" 300
  films_run 2 || fail "The app has not updated itself"
  in_config films/compose.yaml 'pretend-films:v1.1.0' || fail "Git has another version"

  say "A broken one comes out"
  publish_films v1.1.1 3 broken; look_for_versions
  den_shows "$by_itself | any(.status == \"failed\")" 300
  films_run 2 || fail "The version before is not back"
  in_config films/compose.yaml 'pretend-films:v1.1.0' || fail "Git still has the broken version"
  message_is_there "Couldn't update Films to v1.1.1. Previous app state restored"
  # The den looks every 30 seconds.
  look_for_versions; sleep 70
  local count; count="$(den_state | jq "$by_itself | length")"
  [ "$count" = 2 ] || fail "The app has updated itself $count times"
  den_shows "$(offer films v1.1.1) | .failedBefore"

  say "The next one works again"
  publish_films v1.1.2 4; look_for_versions
  den_shows "$by_itself | length == 3 and all(.[]; .status != \"running\")" 300
  films_run 4 || fail "The app has not updated itself"
  in_config films/compose.yaml 'pretend-films:v1.1.2' || fail "Git has another version"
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
clock_in_config() { git --git-dir "$in_git" show main:cloud/clock/compose.yaml | grep -oE 'local/clock:20[0-9]{6}\.[0-9]+'; }
clock_runs() { on docker inspect --format '{{.Config.Image}}' clock-clock-1 | grep -qx "$1"; }
own_image() {
  say "An app whose image the machine builds from a folder in the config repo"
  local first next body finished
  # The config had no version of it. The den has written the one from the first build.
  first="$(clock_in_config)" || fail "Git has no version of the image"
  clock_runs "$first" || fail "Another image runs"
  finished="$(den_ends /api/automations/run '{"id":"cloud/clock/build"}')"
  [ "$(jq -r .status <<< "$finished")" = succeeded ] || fail "The clock build failed: $finished"
  den '/api/automations/log?id=cloud%2Fclock%2Fbuild' | jq -e 'any(.lines[]; .text | contains("Nothing in the image is new"))' > /dev/null ||
    fail "Rebuilding an unchanged program offered a new version: $finished"
  den_shows '.apps[] | select(.id == "cloud/clock") | (.updates // []) == []'
  [ "$(clock_in_config)" = "$first" ] && clock_runs "$first" || fail "An unchanged program replaced the clock"

  say "The owner changes the program in it"
  own_git; git -C "$pc" pull --ff-only -q origin main
  sed -i 's/first clock/second clock/' "$pc/cloud/clock/image/clock"; push "Change the clock"
  den_shows '.apps[] | select(.id == "cloud/clock") | .updates[]?.changes[]?.to' 300
  next="$(den_state | jq -r '.apps[] | select(.id == "cloud/clock") | .updates[0].changes[0].to')"
  body="$(accept clock "$next")"
  den_does /api/apps/action "$body"
  [ "$(clock_in_config)" = "local/clock:$next" ] || fail "Git has another version"
  clock_runs "local/clock:$next" || fail "The new image does not run"
  on docker logs clock-clock-1 | grep -q "second clock" || fail "The old program runs"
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
# den_posts PATH BODY: what the den answers, also when it refuses.
den_posts() { phone -b "$WORK/cookies" -H 'Origin: https://den.example.org' "https://den.example.org$1" --data "$2"; }
both_tokens_end() {
  say "Both tokens of GitHub have ended, and the owner replaces them on the page of the connection"
  local github='.connections[] | select(.id == "github")' seen before
  before="$(git --git-dir "$in_git" show main:cloud/snakeden/secrets.env)"
  printf 'pretend-write-token\npretend-read-token\n' | sudo tee "$world/ended-tokens" > /dev/null
  den_shows "$github | .state == \"failed\"" 180
  den_posts /api/connections/test '{"id":"github"}' | jq -e .problem > /dev/null || fail "The test of the connection passes"
  local limit=$((SECONDS + 90))
  until den '/api/connections/one?id=github' | jq -e '[.tokens[] | select(.isRefused)] | length == 2' > /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || { den '/api/connections/one?id=github'; fail "The page does not name both tokens"; }
    sleep 3
  done
  # One for another repo never takes the place of a good one.
  seen="$(den_posts /api/connections/replace-token \
    '{"id":"github","tokens":[{"name":"GITHUB_TOKEN","value":"pretend-code-token"},{"name":"GITHUB_MACHINES_TOKEN","value":"pretend-next-read-token"}]}')"
  jq -e .problem <<< "$seen" > /dev/null || fail "The den takes any token: $seen"
  timed "New tokens" den_does /api/connections/replace-token \
    '{"id":"github","tokens":[{"name":"GITHUB_TOKEN","value":"pretend-next-write-token"},{"name":"GITHUB_MACHINES_TOKEN","value":"pretend-next-read-token"}]}'
  read_token=pretend-next-read-token
  [ "$(git --git-dir "$in_git" show main:cloud/snakeden/secrets.env)" != "$before" ] || fail "Git still has the old tokens"
  if git --git-dir "$in_git" show main:cloud/snakeden/secrets.env | grep pretend-next; then fail "Git has a token that everybody can read"; fi
  den_shows "$github | .state == \"connected\" and .problem == null" 180
  # The machine reads Git with the new one, and the den writes with the other.
  den_shows '[.apps[] | select(.state == "running")] | length == 6' 180
  look_for_versions
}
usage() {
  say "What the machine needs now"
  den_shows '.loads[] | select(.machineId == "cloud") | .threads == 2 and .cores > 0 and .cores <= 2 and .memory.usedBytes > 300000000 and .memory.usedBytes < .memory.totalBytes' 120
  den_shows '.loads[] | select(.machineId == "cloud") | [.apps[] | select(.memoryBytes > 0) | .id] as $active | (["cloud/traefik", "cloud/snakeden", "cloud/ntfy", "cloud/notes", "cloud/films"] - $active | length) == 0' 120
  result "The machine needs" "$(den_state | jq -c '.loads[] | select(.machineId == "cloud")')"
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
  timed "An image from a folder" own_image
  timed "An automation" automation
  timed "New tokens of GitHub" both_tokens_end
  usage
  only_what_the_token_may
}
# weeks_are_back: what has to be there on a new disk, after a restore.
weeks_are_back() {
  message "A message in the new topic after the restore" films
  den_shows '.automations[] | select(.shortName == "Tidy up") | .nextRunAt != null'
  [ "$(tidied)" -ge 2 ] || fail "What the automation wrote is gone"
  den_runs 0.1.2 || fail "Another den runs"
  # The old image is gone, so the machine has built one of today, and the den has written that.
  clock_runs "$(clock_in_config)" || fail "Git has another version of the clock than the machine"
  films_run 4 || fail "The other app has another version or other data"
}
