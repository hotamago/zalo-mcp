import { test } from "node:test";
import assert from "node:assert/strict";
import { desktopEnv } from "./browser-session.ts";

const full = {
    PATH: "/usr/bin",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-0",
    XAUTHORITY: "/home/u/.Xauthority",
};

test("desktopEnv leaves a complete environment and other platforms alone", () => {
    assert.equal(desktopEnv({ platform: "linux", env: full }), full);
    const bare = { PATH: "/usr/bin" };
    assert.equal(desktopEnv({ platform: "darwin", env: bare }), bare);
    assert.equal(desktopEnv({ platform: "win32", env: bare }), bare);
});

test("desktopEnv restores the session bus a filtered MCP environment drops", () => {
    const env = desktopEnv({
        platform: "linux",
        env: { PATH: "/usr/bin", HOME: "/home/u" },
        uid: 1000,
        exists: (p) => p === "/run/user/1000" || p === "/run/user/1000/bus",
        listPids: () => [],
    });
    assert.equal(env.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
    assert.equal(env.PATH, "/usr/bin");
});

test("desktopEnv takes the display from a desktop process of the same user only", () => {
    const procs: Record<string, { uid: number; comm: string; environ: string }> = {
        1: { uid: 0, comm: "gnome-shell", environ: "DISPLAY=:9\0WAYLAND_DISPLAY=wayland-9\0" },
        2: { uid: 1000, comm: "bash", environ: "DISPLAY=:7\0" },
        3: { uid: 1000, comm: "chrome", environ: "HOME=/home/u\0DISPLAY=:1\0WAYLAND_DISPLAY=wayland-0\0SECRET=x\0" },
    };
    const env = desktopEnv({
        platform: "linux",
        env: { PATH: "/usr/bin" },
        uid: 1000,
        exists: () => false,
        listPids: () => Object.keys(procs),
        readProc: (pid) => procs[pid],
    });
    assert.equal(env.DISPLAY, ":1");
    assert.equal(env.WAYLAND_DISPLAY, "wayland-0");
    assert.equal(env.SECRET, undefined);
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, undefined);
});

test("desktopEnv keeps variables that are already set", () => {
    const env = desktopEnv({
        platform: "linux",
        env: { DISPLAY: ":5" },
        uid: 1000,
        exists: () => true,
        listPids: () => ["3"],
        readProc: () => ({ uid: 1000, comm: "chrome", environ: "DISPLAY=:1\0" }),
    });
    assert.equal(env.DISPLAY, ":5");
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
});
