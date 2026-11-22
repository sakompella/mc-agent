{ pkgs }:
let
  runtimeImage = builtins.fromJSON (builtins.readFile ./image.json);
  # The label the launcher compares with the checkout (`sandbox/src/image-inputs.ts`): the sha256 of the sha256 of each file `image.json` lists as an input, joined by newlines.
  inputsHash = builtins.hashString "sha256" (
    pkgs.lib.concatStringsSep "\n" (map (file: builtins.hashFile "sha256" (./. + "/${file}")) runtimeImage.inputs)
  );
  envPackages = {
    pi-durable = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@earendil-works/pi-durable/-/pi-durable-1.4.0.tgz";
      hash = "sha256-bU3t16NCFRvKi5YvNaYjExLLEOUiZ5ZzTmZErQL0giQ=";
    };
    chord = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@earendil-works/chord/-/chord-1.4.0.tgz";
      hash = "sha256-Pr4uEfZsJBYmjfx4o2+p+jwIiarmJpalgs9T0VobGnM=";
    };
    pi-telemetry = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@earendil-works/pi-telemetry/-/pi-telemetry-1.4.0.tgz";
      hash = "sha256-KLgy85OSHYMD21IARjoLDHFDzXUyhs2KgUzR38VI2cg=";
    };
  };
  typebox = pkgs.fetchurl {
    url = "https://registry.npmjs.org/typebox/-/typebox-1.3.27.tgz";
    hash = "sha256-WiiLzT1o9EVn3oSxheBNIF731bU2AoRrw9sw/dIZ3aM=";
  };
  npm =
    name: version: hash:
    pkgs.fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${builtins.baseNameOf name}-${version}.tgz";
      inherit hash;
    };
  tsrsVersion = "0.18.0-ts7.1.0-dev.20260929";
  tsrsNative =
    {
      x86_64-linux = npm "@tsrs/linux-x64-musl" tsrsVersion "sha512-LHk+AOAtXuTlhJhOJ2+elriEIX17ycXljojeNxrrzckOipTG1LksoVWuCSas2nu00EnWAzrdKpt9oqPylUKZfQ==";
      aarch64-linux = npm "@tsrs/linux-arm64-musl" tsrsVersion "sha512-Lw7VVU/YQ9JcarODICEiwzMLdFqZprqh5RGTgbS5Uc6I95P635/g5xA1pOC8RVs4efBvAR30J54iDG3l5JEYiw==";
    }
    .${pkgs.stdenv.hostPlatform.system};
  tsrs = pkgs.runCommand "sandbox-tsrs" { } ''
    mkdir -p $out/lib/tsrs $out/bin
    tar xf ${tsrsNative} -C $out/lib/tsrs --strip-components=1
    ln -s ../lib/tsrs/tsrs $out/bin/tsrs
    ln -s ../lib/tsrs/tsrs $out/bin/tsc
  '';
  typePackages = {
    "@types/bun" = npm "@types/bun" "1.4.3" "sha512-N67Pqy8JXbAY/j0tNraS3V5mubGvc6rrrNDmDCtZLlFzccbUJPDb0tvgUBC5q4m8ybkP93Jcn1QB+RYQ6PvBhw==";
    bun-types = npm "bun-types" "1.4.3" "sha512-tinRJNGOmUN+tEAsn2y2e942n9JHRHR42iUYzDH75NmhJqVBokGSQkkfSFdNWwsANIdrK6ACH9t01M452YyTwg==";
    "@types/node" = npm "@types/node" "26.6.5" "sha512-uMzsv9stDdofIZBx4UGh4Z9ZgXnGC9seRDscilBcTHAeOFk67MZg/k9bWVfO+bk4qZmG+l52hRnLwUiH2LnJTg==";
    undici-types = npm "undici-types" "8.12.3" "sha512-EXE4ydL3S76dFb27UFjNVZHTyv/TLdATj/KUe29ptdcg6qXL48J2tZ3126E5kICj5jn781OR+XlVH1N6Mz8jbA==";
  };
  types = pkgs.runCommand "sandbox-types" { } (
    pkgs.lib.concatStringsSep "\n" (pkgs.lib.mapAttrsToList (name: tarball: ''
      mkdir -p $out/opt/lamo/types/node_modules/${name}
      tar xf ${tarball} -C $out/opt/lamo/types/node_modules/${name} --strip-components=1
    '') typePackages)
  );
  processGuardian = pkgs.pkgsStatic.stdenv.mkDerivation {
    pname = "sandbox-process-guardian";
    version = "1";
    src = ./process-guardian.c;
    dontUnpack = true;
    buildPhase = "$CC -O2 -Wall -Wextra $src -o process-guardian";
    installPhase = "mkdir -p $out/bin; cp process-guardian $out/bin/lamo-process-guardian";
  };
  envServer = pkgs.runCommand "sandbox-env-server" { nativeBuildInputs = [ pkgs.bun ]; } (
    pkgs.lib.concatStringsSep "\n" (pkgs.lib.mapAttrsToList (name: tarball: ''
      mkdir -p node_modules/@earendil-works/${name}
      tar xf ${tarball} -C node_modules/@earendil-works/${name} --strip-components=1
    '') envPackages)
    + ''
      mkdir -p node_modules/typebox $out/opt/lamo
      tar xf ${typebox} -C node_modules/typebox --strip-components=1
      cp ${./src/env-server.ts} env-server.ts
      cp ${./src/env-protocol.ts} env-protocol.ts
      bun build --target=bun --outfile=$out/opt/lamo/env-server.js env-server.ts
    ''
  );
  root = pkgs.runCommand "sandbox-root" { } ''
    mkdir -p $out/etc $out/tmp $out/run $out/var/tmp $out/work $out/usr/bin $out/node_modules $out/bin
    ln -s ${pkgs.coreutils}/bin/env $out/usr/bin/env
    ln -s /node_modules/mcsdk/commands/papercut.ts $out/bin/papercut
    ln -s /node_modules/mcsdk/commands/heartbeat.ts $out/bin/heartbeat
    echo 'sandbox:x:1000:1000::/work:/bin/false' > $out/etc/passwd
    echo 'sandbox:x:1000:' > $out/etc/group
    touch $out/etc/hosts
  '';
  image =
    name: contents:
    pkgs.dockerTools.buildLayeredImage {
      inherit name;
      tag = runtimeImage.tag;
      contents = [
        pkgs.bun
        pkgs.bash
        pkgs.coreutils
        pkgs.findutils
        pkgs.gnugrep
        pkgs.gnused
        pkgs.procps
        pkgs.python3
        pkgs.gawk
        pkgs.diffutils
        pkgs.file
        envServer
        processGuardian
        tsrs
        types
        root
      ]
      ++ contents;
      extraCommands = ''
        chmod 1777 tmp
      '';
      config = {
        User = "1000:1000";
        WorkingDir = "/work";
        Labels."lamo.image-inputs" = inputsHash;
        Env = [
          "PATH=/bin"
          "HOME=/work"
          "BUN_INSTALL_CACHE_DIR=/tmp/bun"
          "LD_LIBRARY_PATH=${pkgs.stdenv.cc.cc.lib}/lib"
        ];
      };
    };
in
{
  runtime = image runtimeImage.name [ ];
  probe = image "localhost/lamo-sandbox-probe" [ ];
}
