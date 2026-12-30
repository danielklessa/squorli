// Loaded into `cap` on Windows only (sync.mjs). Capacitor 9 links ios/App/CapApp-SPM/symlinks/capacitor-ios to the installed
// @capacitor/ios, and Windows lets only administrators and developer mode create a directory symlink (EPERM,
// ionic-team/capacitor#8851). A junction needs no right and is enough: Windows only writes Package.swift, the Mac that
// builds the app makes its own link when it runs sync (the link is ignored by git). Remove this once that issue is fixed.
const fs = require("node:fs");
const path = require("node:path");

const symlink = fs.symlink;
fs.symlink = (target, link, type, done) =>
  type === "dir" ? symlink(path.resolve(path.dirname(link), target), link, "junction", done) : symlink(target, link, type, done);
