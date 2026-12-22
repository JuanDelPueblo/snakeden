#!/bin/bash
# Remembers that this version has worked on this machine.
/usr/libexec/snakeden/version worked 2> /dev/null ||
  /usr/libexec/snakeden/version >> /var/lib/snakeden/healthy-versions
