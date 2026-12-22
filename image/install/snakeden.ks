bootc --source-imgref containers-storage:localhost/snakeden-os:install --target-imgref TARGET

# The installer tries to give the files that it writes their SELinux labels, but
# its program for that does nothing in here. Without the labels, nobody can log in.
%post --nochroot --erroronfail
setfiles -F -r /mnt/sysroot /mnt/sysroot/etc/selinux/targeted/contexts/files/file_contexts /mnt/sysroot/etc /mnt/sysroot/var
%end
