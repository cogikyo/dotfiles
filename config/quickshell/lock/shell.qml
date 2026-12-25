//@ pragma Env QT_DISABLE_HW_TEXTURES_CONVERSION=1
pragma ComponentBehavior: Bound
import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Hyprland
import Quickshell.Wayland
import Quickshell.Services.Pam
import Quickshell.Services.Mpris

ShellRoot {
    id: shell
    settings.watchFiles: false

    readonly property bool locking: Quickshell.env("LOCK_MODE") === "lock"
    property string pending: ""
    property bool busy: false
    property var weather: null
    readonly property var player: {
        const all = Mpris.players.values
        return all.find(p => p.isPlaying) ?? all.find(p => p.identity === "Spotify") ?? all[0] ?? null
    }

    signal rejected(string text)

    function check(password) {
        if (busy)
            return
        pending = password
        busy = true
        if (!pam.start()) {
            busy = false
            rejected("PAM did not start")
        }
    }

    function accept() {
        console.info("lock pam: success")
        if (!locking) {
            Qt.quit()
            return
        }
        lock.locked = false
        done.start()
    }

    PamContext {
        id: pam
        configDirectory: Quickshell.shellDir + "/pam"
        config: "lock"
        onPamMessage: {
            if (responseRequired) {
                respond(shell.pending)
                shell.pending = ""
            }
        }
        onCompleted: result => {
            shell.busy = false
            console.info("lock pam:", PamResult.toString(result))
            if (result === PamResult.Success)
                shell.accept()
            else
                shell.rejected("")
        }
        onError: error => {
            shell.busy = false
            console.warn("lock pam error:", PamError.toString(error))
            shell.rejected("Authentication error")
        }
    }

    Process {
        id: forecast
        command: [Quickshell.env("HOME") + "/.local/bin/ewwd", "query", "weather"]
        running: true
        stdout: StdioCollector {
            onStreamFinished: {
                try {
                    const w = JSON.parse(text)
                    shell.weather = w.temp === null || w.temp === undefined ? null : w
                } catch (e) {
                    console.warn("lock weather:", e)
                }
            }
        }
    }

    Timer {
        interval: 600000
        running: true
        repeat: true
        onTriggered: forecast.running = true
    }

    property var feed: null
    property string feedKey: ""

    Process {
        command: [Quickshell.env("HOME") + "/.local/bin/ewwd", "subscribe", "music"]
        running: true
        stdout: SplitParser {
            onRead: line => {
                let data
                try {
                    data = JSON.parse(line).data
                } catch (e) {
                    console.warn("lock music feed:", e)
                    return
                }
                const canvas = data?.has_canvas ? (data.canvas_path ?? "") : ""
                const art = data?.has_art ? (data.art_path ?? "") : ""
                const key = JSON.stringify([data?.title, canvas, art, data?.queue, data?.history])
                if (key === shell.feedKey)
                    return
                shell.feedKey = key
                shell.feed = { title: data?.title ?? "", canvas: canvas, art: art, queue: data?.queue ?? [], history: data?.history ?? [] }
            }
        }
    }

    Timer {
        id: done
        interval: 300
        onTriggered: Qt.quit()
    }

    readonly property int cover: Number(Quickshell.env("LOCK_COVER_WORKSPACE") ?? 0)
    readonly property var exposures: [
        "openwindow", "closewindow", "movewindow", "movewindowv2", "pin", "changefloatingmode",
        "workspace", "workspacev2", "focusedmon", "focusedmonv2", "moveworkspace", "moveworkspacev2",
        "activespecial", "activespecialv2", "openlayer", "closelayer",
        "monitoradded", "monitoraddedv2", "monitorremoved", "monitorremovedv2", "configreloaded"
    ]
    property string clearOutput: ""
    property string candidate: ""
    property bool dirty: false
    property bool checked: !locking || !(cover > 0)

    function shows(screen) {
        const name = screen?.name ?? ""
        return name !== "" && clearOutput === name
    }

    function inspect() {
        if (checked) {
            clearOutput = ""
            candidate = ""
            settle.stop()
        }
        if (!locking)
            return
        if (scene.running) {
            dirty = true
            return
        }
        scene.running = true
    }

    function judge(text) {
        if (!(cover > 0))
            return ""
        let monitors, clients, layers
        try {
            [monitors, clients, layers] = text.split("\n\n\n").map(part => JSON.parse(part))
        } catch (e) {
            console.warn("lock scene:", e)
            return ""
        }
        if (!Array.isArray(monitors) || !Array.isArray(clients) || !layers)
            return ""
        const focused = monitors.filter(m => m.focused)
        if (focused.length !== 1)
            return ""
        const monitor = focused[0]
        if (monitor.activeWorkspace?.id !== cover || monitor.specialWorkspace?.name !== "")
            return ""
        if (clients.some(c => c.class !== "GLava" && (c.pinned !== false || c.workspace?.id === cover)))
            return ""
        const levels = layers[monitor.name]?.levels
        if (!levels || ["1", "2", "3"].some(level => levels[level]?.length !== 0))
            return ""
        return monitor.name
    }

    Process {
        id: scene
        command: ["hyprctl", "--batch", "j/monitors; j/clients; j/layers"]
        stdout: StdioCollector { id: sceneOut }
        onExited: code => {
            if (shell.dirty) {
                shell.dirty = false
                running = true
                return
            }
            const name = code === 0 ? shell.judge(sceneOut.text) : ""
            if (!shell.checked) {
                shell.clearOutput = name
                shell.checked = true
                return
            }
            shell.candidate = name
            if (name)
                settle.restart()
        }
    }

    Timer {
        id: settle
        interval: 500
        onTriggered: shell.clearOutput = shell.candidate
    }

    Timer {
        interval: 1000
        running: !shell.checked
        onTriggered: {
            shell.clearOutput = ""
            shell.checked = true
        }
    }

    Connections {
        target: Hyprland
        function onRawEvent(event) {
            if (event.name === "openwindow" && event.parse(4)[2] === "GLava")
                return
            if (shell.exposures.includes(event.name))
                shell.inspect()
        }
        function onFocusedMonitorChanged() { shell.inspect() }
        function onFocusedWorkspaceChanged() { shell.inspect() }
    }

    Component.onCompleted: inspect()

    Process {
        id: bar
        property color tint: "transparent"
        readonly property var monitor: Hyprland.focusedMonitor?.lastIpcObject ?? null
        readonly property int depth: Math.round((monitor?.height ?? 0) * 100 / 1080)
        running: true
        stdinEnabled: true
        command: monitor?.width > 0 && depth > 0 ? [
            "setpriv", "--pdeathsig", "TERM",
            "glava", "-e", "lock_rc.glsl", "--stdin",
            "-r", `setgeometry ${monitor.x} ${monitor.y + monitor.height - depth} ${monitor.width} ${depth}`
        ] : []
        onRunningChanged: paint.restart()
        onTintChanged: paint.restart()
    }

    Timer {
        id: paint
        interval: 100
        onTriggered: if (bar.running) bar.write(`${bar.tint.r},${bar.tint.g},${bar.tint.b},${bar.tint.a}\n`)
    }

    component Screen: Face {
        id: face
        busy: shell.busy
        weather: shell.weather
        feed: shell.feed
        player: shell.player
        onSubmitted: password => shell.check(password)

        Binding {
            target: bar
            property: "tint"
            value: face.tint
        }

        Connections {
            target: shell
            function onRejected(text) { face.reject(text) }
        }
    }

    Loader {
        active: !shell.locking
        sourceComponent: FloatingWindow {
            implicitWidth: 1920
            implicitHeight: 1080
            color: "black"
            onClosed: Qt.quit()

            Screen { anchors.fill: parent }
        }
    }

    WlSessionLock {
        id: lock
        locked: shell.locking && shell.checked
        onSecureChanged: console.warn(secure ? "lock-secure: acquired" : "lock-secure: lost")

        WlSessionLockSurface {
            id: surface
            color: "transparent"

            Screen {
                anchors.fill: parent
                clear: shell.shows(surface.screen)
            }
        }
    }
}
