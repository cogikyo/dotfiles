pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects

Rectangle {
    id: root
    color: root.clear ? "transparent" : "black"
    opacity: root.clear ? root.reveal : 1

    property real reveal
    NumberAnimation on reveal { from: 0; to: 1; duration: 450; easing.type: Easing.OutCubic }

    readonly property color navy: "#222536"
    readonly property color lavender: "#aeb9f8"
    readonly property color steel: "#7690b9"
    readonly property color blue: "#7492ef"
    readonly property color peach: "#f2a170"
    readonly property color pink: "#e36cb8"
    readonly property color shade: "#131626"
    readonly property color night: "#181b2c"
    readonly property string face: "Adwaita Sans"
    readonly property real s: height / 1080
    readonly property real edge: 96 * s

    readonly property color tint: music.tint
    property bool clear: false
    property bool busy: false
    property var weather: null
    property var player: null
    property var feed: null
    property string message: ""
    property date now: new Date()

    signal submitted(string password)

    function reject(text) {
        input.clear()
        message = text
        helix.fail()
        input.forceActiveFocus()
    }

    Image {
        anchors.fill: parent
        visible: !root.clear
        source: "file:///usr/share/backgrounds/dotfiles/dna-still.png"
        fillMode: Image.PreserveAspectCrop
    }

    MouseArea {
        anchors.fill: parent
        onClicked: input.forceActiveFocus()
    }

    Timer {
        running: true
        repeat: true
        interval: 1000
        onTriggered: root.now = new Date()
    }

    component Label: Text {
        font.family: root.face
        font.pixelSize: 30 * root.s
        color: root.lavender
    }

    Column {
        anchors.top: parent.top
        anchors.left: parent.left
        anchors.topMargin: 64 * root.s
        anchors.leftMargin: root.edge
        spacing: 4 * root.s
        layer.enabled: true
        layer.effect: MultiEffect {
            shadowEnabled: true
            shadowColor: root.shade
            shadowBlur: 0.5
        }

        Text {
            text: Qt.formatTime(root.now, "HH:mm")
            font.family: "Archivo"
            font.weight: Font.Medium
            font.variableAxes: ({ "wght": 500 })
            font.pixelSize: 150 * root.s
            color: root.blue
        }

        Row {
            spacing: 16 * root.s

            Label { text: Qt.formatDate(root.now, "dddd, MMMM d") }

            Label {
                visible: root.weather !== null
                text: "·"
                color: root.steel
            }

            Label {
                visible: root.weather !== null
                anchors.verticalCenter: parent.verticalCenter
                text: (root.weather?.icon ?? "").trim()
                font.family: "Symbols Nerd Font"
                font.pixelSize: 28 * root.s
            }

            Label {
                visible: root.weather !== null
                leftPadding: -6 * root.s
                text: `${root.weather?.temp ?? ""}°`
            }
        }
    }

    Helix {
        id: helix
        z: 1
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.rightMargin: root.edge * 0.75
        anchors.bottomMargin: 42 * root.s
        width: parent.width * 0.58
        height: 160 * root.s
        active: input.length > 0
        checking: root.busy
        pale: root.lavender
        strand: root.blue
    }

    Music {
        id: music
        anchors.right: parent.right
        anchors.top: parent.top
        room: helix.y - 36 * root.s
        floor: root.height
        s: root.s
        player: root.player
        feed: root.feed
        text: root.lavender
        muted: root.steel
        active: root.peach
        well: root.navy
        night: root.night
        shade: root.shade
        face: root.face
    }

    Text {
        anchors.horizontalCenter: helix.horizontalCenter
        anchors.bottom: helix.top
        anchors.bottomMargin: 8 * root.s
        visible: root.message !== ""
        text: root.message
        font.family: root.face
        font.pixelSize: 20 * root.s
        color: root.pink
    }

    TextInput {
        id: input
        property int last: 0
        width: 1
        height: 1
        opacity: 0
        echoMode: TextInput.Password
        enabled: !root.busy
        onTextEdited: {
            root.message = ""
            helix.pulse(length < last)
            last = length
        }
        onTextChanged: if (length === 0) last = 0
        onAccepted: if (text) root.submitted(text)
        Keys.onEscapePressed: clear()
        Component.onCompleted: forceActiveFocus()
    }
}
