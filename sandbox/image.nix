{ pkgs }:
let
  runtimeImage = builtins.fromJSON (builtins.readFile ./image.json);
  sdk = pkgs.runCommand "mcsdk" { } ''
    mkdir -p $out/node_modules/mcsdk $out/docs
    cp -r ${../mcsdk}/src ${../mcsdk}/package.json $out/node_modules/mcsdk/
    cp ${../mcsdk}/README.md $out/docs/README.md
  '';
  root = pkgs.runCommand "sandbox-root" { } ''
    mkdir -p $out/etc $out/tmp $out/run $out/var/tmp $out/work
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
