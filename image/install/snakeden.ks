bootc --source-imgref containers-storage:localhost/snakeden-os:install --target-imgref TARGET

# The installer tries to give the files that it writes their SELinux labels, but
# its program for that does nothing in here. Without the labels, nobody can log in.
%post --nochroot --erroronfail
# setfiles refuses a path with a link in it, and /mnt/sysroot is one.
root="$(realpath /mnt/sysroot)"
setfiles -F -r "$root" "$root/etc/selinux/targeted/contexts/files/file_contexts" "$root/etc" "$root/var"
%end
