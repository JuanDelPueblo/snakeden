#!/bin/bash
# Remembers that this version has worked on this machine. Greenboot runs this
# with "bash -C", which refuses to overwrite a file with a plain ">".
/usr/libexec/snakeden/version >| /var/lib/snakeden/healthy-version
