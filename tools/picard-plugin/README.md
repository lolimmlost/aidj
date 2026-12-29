# AIDJ Save, a plugin for Picard 3

Lets AIDJ (Admin > Fix tags) tag new MeTube downloads and move them into the music folder, and change or delete any song
there. Tested with Picard 3.0.6.

Anyone with the key and access to the port can change and delete songs in the music folder. Keep the port on your home network.

1. Copy this folder into Picard's config folder as `aidj-save`.
2. Give the Picard container a port and a key (`openssl rand -hex 24`), and restart it:

   ```yaml
   ports:
     - 8765:8765
   environment:
     - AIDJ_PICARD_KEY=<the key>
   ```

3. Install and enable it, then restart the container once more. For the image `jlesage/musicbrainz-picard`, whose own
   `picard-cli` is a different tool:

   ```sh
   P="docker exec <container> su-exec app env HOME=/config python3 -m picard.cli -c /config/Picard.ini --yes plugins"
   $P install /config/aidj-save
   $P enable aidj-save
   docker restart <container>
   ```

4. Give AIDJ `PICARD_URL` (`http://<server>:8765`) and `PICARD_KEY` (the same key).

Folders, if yours differ: `AIDJ_PICARD_ROOT` (`/storage`), `AIDJ_PICARD_INBOX` (`_metube`, inside the root),
`AIDJ_PICARD_BACKUPS` (`/config/aidj-originals`, the originals of the last 30
changed songs, and deleted songs for 30 days).

To update it, copy this folder over the old one and restart the container.
