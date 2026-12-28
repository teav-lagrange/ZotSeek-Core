/** Origin of a passage or a keyword hit shown in search results. */
export type TextSourceType =
  | 'abstract'      // Title + abstract (summary chunk)
  | 'fulltext'      // Legacy: generic full text
  | 'title_only'    // Title only (no abstract available)
  | 'summary'       // Same as abstract, from chunker
  | 'methods'       // Introduction, Background, Methods, etc.
  | 'findings'      // Results, Discussion, Conclusions, etc.
  | 'content'       // Generic content (fallback when sections not detected)
  | 'note'          // Child note text (issue #50)
  | 'annotation';   // Annotation comment shown for a keyword hit; never stored (issue #65)
