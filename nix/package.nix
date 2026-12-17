{
  lib,
  buildNpmPackage,
  importNpmLock,
  fetchurl,
  stdenv,
  nodejs_24,
  makeWrapper,
  # The commit this is built from (the flake passes self.rev), written to lib/helm/version.json for the server. Run
  # from a checkout (`node server/main.ts`) there is no version.json and the server reports "dev".
  rev ? "unknown",
  shortRev ? "unknown",
  lastModified ? 0,
}: let
  nodejs = nodejs_24;
  package = lib.importJSON ../package.json;
  lock = lib.importJSON ../package-lock.json;

  # The Agent SDK's optional per-platform packages each carry a prebuilt Claude Code binary (hundreds of MB, and
  # they don't run on NixOS anyway: Helm is pointed at the host's claude through HELM_CLAUDE_PATH). Leaving them
  # out of the lock means they are never downloaded and npm skips them as missing optional dependencies.
  isClaudeBinary = name: lib.hasPrefix "node_modules/@anthropic-ai/claude-agent-sdk-" name;
  # Codex (server/codex.ts) does run from npm: a static musl binary per platform. Only this platform's is kept (each is
  # over 100 MB); the others are left out of the lock like Claude's.
  codexPlatform = {
    "x86_64-linux" = "linux-x64";
    "aarch64-linux" = "linux-arm64";
  }.${stdenv.hostPlatform.system} or "none";
  isOtherCodexBinary = name: lib.hasPrefix "node_modules/@openai/codex-" name && name != "node_modules/@openai/codex-${codexPlatform}";
  sdk = "node_modules/@anthropic-ai/claude-agent-sdk";
  packageLock =
    lock
    // {
      packages =
        lib.filterAttrs (name: _: !isClaudeBinary name && !isOtherCodexBinary name) lock.packages
        // lib.optionalAttrs (lock.packages ? ${sdk}) {
          ${sdk} = removeAttrs lock.packages.${sdk} ["optionalDependencies"];
        };
    };
  # Semantic search's model (server/embed.ts MODEL: the same revision and hashes), packaged so nothing is downloaded at
  # run time: all-MiniLM-L6-v2, int8 ONNX (23 MB), and its tokenizer.
  embedRev = "751bff37182d3f1213fa05d7196b954e230abad9";
  embedFile = path: hash:
    fetchurl {
      url = "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${embedRev}/${path}";
      inherit hash;
    };
  embedModel = embedFile "onnx/model_quantized.onnx" "sha256-r9tvGg5FtxXQu5sRdy8DLDmbq9I7/DH+0cFwr8hIvbE=";
  embedTokenizer = embedFile "tokenizer.json" "sha256-2g55kzue1ReYo64niT08X6SiARJs73VYYpbfm00sYqA=";
in
  buildNpmPackage {
    pname = "helm";
    inherit (package) version;
    inherit nodejs;

    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../package.json
        ../package-lock.json
        ../tsconfig.json
        ../server
        (lib.fileset.difference ../web (lib.fileset.maybeMissing ../web/dist))
      ];
    };

    # Every dependency is fetched by its lockfile integrity hash, so there is no npmDepsHash to refresh when
    # package-lock.json changes.
    npmDeps = importNpmLock {
      npmRoot = ../.;
      inherit package packageLock;
    };
    npmConfigHook = importNpmLock.npmConfigHook;

    # Only the web app is built; the server runs its TypeScript directly through Node's type stripping.
    npmBuildScript = "build";

    nativeBuildInputs = [makeWrapper];

    installPhase = ''
      runHook preInstall

      npm prune --omit=dev --no-save --ignore-scripts
      rm -rf node_modules/.bin
      # onnxruntime-web: only its Node build and the one WebAssembly runtime it loads (server/embed.ts); the browser
      # variants are 125 MB.
      find node_modules/onnxruntime-web/dist -type f ! -name ort.node.min.mjs ! -name ort-wasm-simd-threaded.mjs ! -name ort-wasm-simd-threaded.wasm -delete
      # Codex's voice host (GStreamer, 53 MB): Helm never talks to it by voice.
      rm -rf node_modules/@openai/codex-*/vendor/*/codex-resources/voice

      root=$out/lib/helm
      mkdir -p $root/web $out/bin
      cp -r package.json server node_modules $root/
      cp -r web/dist $root/web/
      mkdir -p $root/models/all-MiniLM-L6-v2
      cp ${embedModel} $root/models/all-MiniLM-L6-v2/model_quantized.onnx
      cp ${embedTokenizer} $root/models/all-MiniLM-L6-v2/tokenizer.json
      echo ${lib.escapeShellArg (builtins.toJSON {inherit rev shortRev lastModified;})} > $root/version.json
      # The runner's code as one hash, and its files (server/closure.ts): an update whose build has the same hash
      # restarts only the web service, and agents keep working (nix/live-update.sh).
      ${lib.getExe nodejs} server/closure.ts . --out $root/runner.json

      # APP_ROOT (server/config.ts) is the folder above server/, so web/dist is found next to it. Everything Helm
      # writes goes to HELM_DATA, which defaults to ~/.helm, never here.
      # `helm` runs everything in one process; `helm runner` and `helm web` are the two halves (server/main.ts).
      makeWrapper ${lib.getExe nodejs} $out/bin/helm \
        --chdir $root \
        --add-flags $root/server/main.ts

      runHook postInstall
    '';

    passthru = {inherit nodejs;};

    meta = {
      description = "Self-hosted dashboard for directing long-lived Claude agent projects";
      mainProgram = "helm";
      platforms = lib.platforms.linux;
    };
  }
