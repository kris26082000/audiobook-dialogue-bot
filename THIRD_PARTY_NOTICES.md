# Third-party notices

## Text-To-Conversation (TTC)

The optional Russian literary-dialogue extraction engine is based on the
[F1uctus/ttc](https://github.com/F1uctus/ttc) project by Ilya Nikitin.

- Purpose: extract dialogue replicas from Russian fiction and attribute
  candidate speakers.
- License: GNU General Public License v3.0 or later (GPL-3.0-or-later).
- Upstream reports approximately 99% precision/recall for replica extraction
  and approximately 70% end-to-end actor attribution on its held-out texts.
  These are upstream-reported corpus results, not a guarantee for this bot's
  chapters. Speaker candidates are therefore treated conservatively and
  uncertain or conflicting attributions require human review.

The TTC source and its license are installed from the upstream repository at
image-build time. See the upstream repository for its full license text and
source.
