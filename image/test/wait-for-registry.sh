#!/bin/bash
# Podman can accept the first connection and reset it before the registry
# starts listening. Only retry this read, and fail if the image never appears.
exec curl -fsS --retry 10 --retry-all-errors --retry-delay 1 --retry-max-time 25 --max-time 4 \
  http://localhost:5000/v2/snakeden-os/tags/list
