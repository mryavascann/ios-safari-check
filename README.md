# iOS Safari check

Opens one web page in Safari on Apple's iOS Simulator, cuts the network, starts Safari again and checks that the page still works.

It runs on GitHub's macOS machines. The page's address is a repository secret (`SITE_URL`).

`android/` records Chrome on an Android Emulator in airplane mode next to a desktop Chrome that is online, in one take (`gh workflow run android.yml`).
