# Define systemd services for Bramble's mailbox and signaling relay.
# Also create a user "bramble" with home directory /var/lib/bramble.
#
# This file is meant to be included from your configuration.nix.
{ pkgs, inputs, ... }:
let
  user = "bramble";
  home = "/var/lib/${user}";
  system = pkgs.stdenv.hostPlatform.system;
in
{
  systemd.services."bramble-mailbox" = {
    description = "Bramble sync mailbox";
    documentation = [ "https://github.com/bramble-sh/bramble/tree/main/services/mailbox" ];
    enable = true;
    environment = {
      DATA_DIR = home;
      # It is recommended to provide a token file via a secure mechanism like SOPS
      # or age. The token file needs to be readable by the service's process owner:
      # MAILBOX_TOKEN_FILE = config.sops.secrets."bramble-mailbox-token".path;
      #
      # A possible alternative shown here is to use systemd's LoadCredential feature.
      MAILBOX_TOKEN_FILE = "/run/credentials/bramble-mailbox.service/token";
      PORT = "7401";
    };
    notSocketActivated = true;
    path = with inputs.bramble.packages.${system}; [ bramble-mailbox ];
    serviceConfig = {
      LoadCredential = "token:/etc/bramble/mailbox-token";
      User = user;
      Group = user;
      Restart = "on-failure";
      WorkingDirectory = home;
    };
    script = "bramble-mailbox";
    wantedBy = [ "multi-user.target" ];
  };

  systemd.services."bramble-relay" = {
    description = "Bramble signaling relay";
    documentation = [ "https://github.com/bramble-sh/bramble/tree/main/services/nostr-relay" ];
    enable = true;
    environment = {
      PORT = "7400";
      # Trust NGINX WSS proxy to pass host information
      TRUST_PROXY = "127.0.0.1,::1";
      # Optional: Enable relay debugging
      # RELAY_DEBUG = "1";
    };
    notSocketActivated = true;
    path = with inputs.bramble.packages.${system}; [ bramble-relay ];
    serviceConfig = {
      User = user;
      Group = user;
      Restart = "on-failure";
      WorkingDirectory = home;
    };
    script = "bramble-relay";
    wantedBy = [ "multi-user.target" ];
  };

  users = {
    groups.${user} = { };
    users.${user} = {
      createHome = true;
      home = home;
      group = user;
      isSystemUser = true;
    };
  };
}
