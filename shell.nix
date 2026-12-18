{ pkgs ? import <nixpkgs> {} }:

pkgs.mkShell {
  packages = [
    pkgs.nodejs_22
  ];

  shellHook = ''
    echo "Среда Node.js для Minecraft-бота готова! Версия: $(node -v)"
  '';
}
