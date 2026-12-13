# Art and collections

Engram can choose the artwork Jellyfin and Plex show for each movie and show, and write a movie's
TMDB collection so Jellyfin groups it with the rest of the set. It does this without talking to
either server: it writes files beside the media, in the library folders Engram already owns, and
the media servers pick them up as **local** art and metadata on their next library scan. Jellyfin
and Plex can keep the library mounted read-only.

In the interface: the **Library** section (nav "Library"), tabs Gaps, **Art** (`/library/art`: a grid of every
movie and show, with search and filters) and **Collections** (`/library/collections`), an item's page
(`/library/art/movie/<folder>`; the first `/art...` addresses redirect there),
and **Choose art** on the History page of a disc that was added to the library. Settings, Metadata,
"Artwork and collections" holds the fanart.tv key and the two add-time options.

## What is written where

Item folders are the direct children of the movies and TV library roots (`Name (Year) {tmdb-N}`).
Engram writes only these names, and only in those folders (and their season folders):

| Art | File | Movies | Shows | Jellyfin reads it as | Plex |
|---|---|---|---|---|---|
| Poster | `poster.jpg` | yes | yes | Primary | poster |
| Backdrop | `fanart.jpg` | yes | yes | Backdrop | background |
| Logo | `logo.png` | yes | yes | Logo | clear logo |
| Banner | `banner.jpg` | yes | yes | Banner | banner (shows) |
| Thumb | `landscape.jpg` | yes | yes | Thumb | not read |
| Clear art | `clearart.png` | yes | yes | Art | not read |
| Disc | `disc.png` | yes | no | Disc | not read |
| Season poster | `Season NN/poster.jpg` | | yes | season Primary | not verified |
| Collection | `<movie file name>.nfo` | yes | | collection (box set) | not read |

- The extension follows the image's real format: a PNG poster is written as `poster.png`, a JPEG
  logo as `logo.jpg`. Writing a slot removes the slot's other extensions (`poster.png` when a
  `poster.jpg` is written), because Jellyfin prefers `.png` over `.jpg` under the same name and a
  stale file would win.
- Only JPEG and PNG are accepted (Plex reads no WebP; SVG logos from TMDB are skipped). Images are
  checked by their bytes (magic number, dimensions from the PNG header or JPEG frame, a complete
  file), at most 20 MB.
- Writes go to a temp file in the same folder and then replace the old file. No backup is kept: a
  replaced image is gone.
- Clearing a slot deletes only that slot's names (`poster.jpg|.jpeg|.png|.webp`) in that folder.
  Nothing else is ever deleted, and an `.nfo` only when Engram wrote it.
- Jellyfin names checked against its source (`MediaBrowser.LocalMetadata/Images/LocalImageProvider.cs`):
  it also accepts `folder`, `cover`, `backdrop`, `background`, `clearlogo`, `thumb` and others, and
  picks local images up on a normal scan (no "Replace images" needed). Plex names are from its
  "Local Media Assets" articles; Plex needs **Use local assets** on for the library.
- Episode thumbnails are not offered.

## Collections

TMDB says which collection a movie belongs to (`GET /movie/{id}` → `belongs_to_collection`). Engram
writes it beside the movie as the smallest `.nfo` Jellyfin turns into a collection:

```xml
<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<!-- Written by Engram: the TMDB id and collection only. Jellyfin fills in the rest from TMDB. -->
<movie>
  <uniqueid type="tmdb" default="true">603</uniqueid>
  <set tmdbcolid="2344">
    <name>The Matrix Collection</name>
  </set>
</movie>
```

- **Jellyfin setting it needs:** the library option **Automatically add to collection**
  (`AutomaticallyAddToCollection`, off by default). Its post-scan task groups movies by the set's
  name into a box set once two or more share it; box sets live in Jellyfin's own data folder, so
  the media folder needn't be writable. The NFO metadata reader must be enabled for the library
  (it is unless "Nfo" is listed under the library's disabled local metadata readers).
- **Risk to Jellyfin's own metadata:** a local NFO does not stop Jellyfin fetching from TMDB;
  remote data fills every field the NFO leaves empty (Jellyfin's `MetadataService`). But what the
  NFO does set wins over TMDB for good, so the file carries only the TMDB id (which also pins the
  lookup to the right movie) and the set, never a title, plot or `<lockdata>`. To undo, remove the
  collection in Engram and refresh the movie's metadata in Jellyfin.
- Note that Jellyfin's own TMDB provider already sets the collection for movies it matched on TMDB,
  so with "Automatically add to collection" on most collections appear without these files. The
  files make the grouping explicit and keep it for movies Jellyfin matched differently.
- A movie that already has an `.nfo` Engram didn't write is left alone: writing is refused and the
  reason shown. Engram's files are recognised by the comment on their second line.
- The file is `<movie file name>.nfo` (read whatever the folder holds), one per video file when a
  folder holds several versions.
- **Collection art** is not written: Jellyfin keeps box sets in its data folder and reads no art
  for them from the media folders, so there is nowhere to put it without Jellyfin write access.
- Plex doesn't read `.nfo` files; Plex collections are not touched.

## Sources

- **TMDB** (the TMDB token in Settings): posters, backdrops and logos for movies and shows, season
  posters (`/movie|tv/{id}/images`, `/tv/{id}/season/{n}/images`). Languages offered: English, the
  title's original language, and images with no text. Backdrops with text are also offered as
  thumbs.
- **fanart.tv** (optional personal key, `fanart_api_key`): logos, clear art, disc art, banners,
  thumbs, more posters, backgrounds and season posters (`https://webservice.fanart.tv/v3.2/movies/{tmdb id}`,
  `/tv/{tvdb id}`). TV needs a TheTVDB id: from the folder name (`{tvdb-N}`) or TMDB's
  `external_ids`.
- **A pasted link** or **an uploaded file**.
- Candidates are ranked by language (wanted language first; textless first for backdrops), then
  TMDB votes or fanart.tv likes, then size.
- Lookups are cached in Engram's TMDB cache (images a day, movie details a month, collections a
  week). Clearing TMDB's cache (changing the token) clears these too.
- A folder named without a TMDB id gets one from the finished disc that added it, if any; otherwise
  only links and uploads work for it.
- Another provider is one class with `list_images(kind, ids)` and `allows(url)` in
  `backend/app/core/art_sources.py`, added to `build_sources`.

## Safety

- Items are addressed by kind and folder name; the server derives every path from those, refuses a
  name with separators or `..`, refuses links, and checks the resolved folder is a direct child of
  the resolved library root. The preview endpoint serves only a slot's own file.
- Choosing a candidate fetches only URLs the candidate's source allows (`image.tmdb.org/t/p/original/…`,
  `assets.fanart.tv/fanart/…`).
- Every download (candidate or pasted link): http(s) only, no user name or password in the link,
  standard ports only, host names only (no IP literals, no `localhost`/`.local`/`.lan`/`.internal`),
  every address the name resolves to must be public, at most 3 redirects each checked the same way,
  20 MB at most while streaming. Known limit: the name is resolved again when connecting, so a host
  that changes its DNS answer between the check and the fetch (DNS rebinding) is not stopped.
- API keys never appear in logs or responses (the fanart.tv key is masked like the other keys;
  sending the mask back leaves it unchanged; httpx's request log has keys blanked out).

## When a title is added

Two options, both off by default (Settings, Metadata):

- **Write the collection for new movies** (`art_write_collection_on_add`).
- **Fetch art for new titles** (`art_fetch_on_add`): the top-ranked poster, backdrop and logo the
  title doesn't have yet. Existing art is never replaced.

They run as a background task when a disc's job completes, with short timeouts (60 s overall), and
never fail or delay the add; a failure is one log line.
