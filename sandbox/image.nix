{ pkgs }:
let
  sdk = pkgs.runCommand "mcsdk" { } ''
    mkdir -p $out/node_modules/mcsdk $out/docs
    cp -r ${../mcsdk}/src ${../mcsdk}/package.json $out/node_modules/mcsdk/
    cp ${../mcsdk}/README.md $out/docs/README.md
  '';
  root = pkgs.runCommand "sandbox-root" { } ''
    mkdir -p $out/etc $out/tmp $out/run $out/var/tmp $out/work
    chmod 1777 $out/tmp $out/var/tmp
    echo 'sandbox:x:1000:1000::/work:/bin/false' > $out/etc/passwd
    echo 'sandbox:x:1000:' > $out/etc/group
    touch $out/etc/hosts
  '';
  image =
    name: contents:
    pkgs.dockerTools.buildLayeredImage {
      inherit name;
      tag = "latest";
      contents = [
        pkgs.bun
        sdk
        root
      ]
      ++ contents;
      config = {
        User = "1000:1000";
        WorkingDir = "/work";
        Env = [
          "PATH=/bin"
          "HOME=/work"
          "BUN_INSTALL_CACHE_DIR=/tmp/bun"
        ];
        Cmd = [ "bun" ];
      };
    };
in
{
  runtime = image "localhost/lamo-sandbox" [ ];
  probe = image "localhost/lamo-sandbox-probe" [
    pkgs.python3
    pkgs.coreutils
  ];
}
