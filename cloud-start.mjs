import { chown, chmod } from "node:fs/promises";

const mount = process.env.RAILWAY_VOLUME_MOUNT_PATH;
if (process.getuid?.() === 0) {
  if (mount === "/yiqidu-data") {
    await chown(mount, 1000, 1000);
    await chmod(mount, 0o700);
  }
  process.setgroups([1000]);
  process.setgid(1000);
  process.setuid(1000);
}

await import("./server.mjs");
