{ pkgs }:
let
  runtimeImage = builtins.fromJSON (builtins.readFile ./image.json);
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
  sdk = pkgs.runCommand "mcsdk" { } ''
    mkdir -p $out/node_modules/mcsdk $out/docs $out/bin
    cp -r ${../mcsdk}/src ${../mcsdk}/commands ${../mcsdk}/package.json $out/node_modules/mcsdk/
    cp ${../mcsdk}/README.md $out/docs/README.md
    ln -s /node_modules/mcsdk/commands/papercut.ts $out/bin/papercut
  '';
  root = pkgs.runCommand "sandbox-root" { } ''
    mkdir -p $out/etc $out/tmp $out/run $out/var/tmp $out/work $out/usr/bin
    ln -s ${pkgs.coreutils}/bin/env $out/usr/bin/env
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
        sdk
        envServer
        processGuardian
        root
      ]
      ++ contents;
      extraCommands = ''
        chmod 1777 tmp
      '';
      config = {
        User = "1000:1000";
        WorkingDir = "/work";
        Env = [
          "PATH=/bin"
          "HOME=/work"
          "BUN_INSTALL_CACHE_DIR=/tmp/bun"
        ];
      };
    };
in
{
  runtime = image runtimeImage.name [ ];
  probe = image "localhost/lamo-sandbox-probe" [
    pkgs.python3
  ];
}
