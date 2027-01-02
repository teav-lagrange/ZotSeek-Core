# SQLite diagrams

[Database reference](../DATABASE.md) · [Annotated v33 SQL](../schema/v33.sql) · [Relationships](#relationships) · [Logical data model](#logical-data-model)

[SQLite schema v34](v34.md) is active in alpha-10 development builds. The diagrams below document the alpha-9 baseline.

## Relationships

**ZotSeek-Core 2.1.0-alpha-8.2 · SQLite schema v33**

Generated 2027-01-01 UTC · Document revision `5c361995`

[Mermaid source](v33-er.mmd) · [SVG](v33-er.svg) · [PNG](v33-er.png)

```mermaid
erDiagram
    accTitle: Relationships and cardinalities · ZotSeek-Core 2.1.0-alpha-8.2     ·     SQLite schema v33
    accDescr: Solid lines show declared foreign keys. Dashed lines show links managed by Core.
    items ||--o{ chunks : "item_pk FK"
    items ||--o{ item_models : "item_pk FK"
    item_models |o..o{ chunks : "item_pk + model_id"
    items |o..o| orphan_items : "item_pk"
    metadata {
        TEXT key PK "NULL²"
        TEXT value "NULL"
    }
    items {
        INTEGER item_pk PK "NOT NULL¹"
        TEXT library_key "NOT NULL"
        TEXT item_key "NOT NULL"
    }
    chunks {
        INTEGER item_pk PK, FK "NOT NULL"
        INTEGER chunk_index PK "NOT NULL"
        TEXT model_id PK "NOT NULL"
        TEXT note_key "NULL"
        TEXT attachment_key "NULL"
    }
    item_models {
        INTEGER item_pk PK, FK "NOT NULL"
        TEXT model_id PK "NOT NULL"
    }
    orphan_items {
        INTEGER item_pk PK "NOT NULL¹"
        TEXT library_key "NOT NULL"
        TEXT item_key "NOT NULL"
    }
```

### ER legend

| Symbol | Meaning |
| --- | --- |
| Solid line · dashed line | Declared foreign key · association maintained by Core |
| Two bars · circle and bar · circle and fork | Exactly one · zero or one · zero or more |
| PK · FK | Primary key · foreign key |
| `NOT NULL` · `NULL` | Required value · NULL allowed |
| `NOT NULL¹` | SQLite assigns an integer when given NULL. |
| `NULL²` | The model requires `metadata.key`. SQLite permits NULL in this column. |

## Logical data model

[Mermaid source](v33-mld.mmd) · [SVG](v33-mld.svg) · [PNG](v33-mld.png)

<!-- GitHub strips <u> from block labels. Restore the key underline in its renderer. -->
```mermaid
---
config:
  block:
    padding: 2
  theme: base
  themeCSS: |
    .node.primary .nodeLabel b:first-child { text-decoration: underline; }
    .flowchart-link { stroke-width: 2px; }
  themeVariables:
    fontFamily: monospace
    fontSize: 15px
    lineColor: "#168a83"
    arrowheadColor: "#168a83"
---
block-beta
  columns 17
  %% All five relations come from schema/v33.sql. Layout spaces are not links.
  banner["<b>Logical data model   /   MERISE</b>"]:17
  version["<b>ZotSeek-Core 2.1.0-alpha-8.2     ·     SQLite schema v33</b>"]:17
  context["5 relations   ·   38 attributes   ·   2 foreign keys   ·   Rev. 5c361995   ·   Generated 2027-01-01 UTC"]:17
  space:17
  table_item_models["<b>item_models</b>               Coverage"]:5  space  table_items["<b>items</b>            Shared identities"]:5  space  table_chunks["<b>chunks</b>                    Passages"]:5
  item_models_item_pk["<b><u>#item_pk</u></b>         PK 1/2   <b>NOT NULL</b>"]:5  space  items_item_pk["<b><u>item_pk</u></b>          PK 1/1  <b>NOT NULL¹</b>"]:5  space  chunks_item_pk["<b><u>#item_pk</u></b>         PK 1/3   <b>NOT NULL</b>"]:5
  item_models_model_id["<b><u>model_id</u></b>         PK 2/2   <b>NOT NULL</b>"]:5  space  items_library_key["library_key          U1   <b>NOT NULL</b>"]:5  space  chunks_chunk_index["<b><u>chunk_index</u></b>      PK 2/3   <b>NOT NULL</b>"]:5
  item_models_indexed_at["indexed_at                <b>NOT NULL</b>"]:5  space  items_item_key["item_key             U1   <b>NOT NULL</b>"]:5  space  chunks_model_id["<b><u>model_id</u></b>         PK 3/3   <b>NOT NULL</b>"]:5
  item_models_content_hash["content_hash              <b>NOT NULL</b>"]:5  space  items_title["title                     <b>NOT NULL</b>"]:5  space  chunks_chunk_text["chunk_text                    NULL"]:5
  item_models_was_truncated["was_truncated             <b>NOT NULL</b>"]:5  space  items_abstract["abstract                      NULL"]:5  space  chunks_text_source["text_source               <b>NOT NULL</b>"]:5
  item_models_pages_indexed["pages_indexed             <b>NOT NULL</b>"]:5  space  items_model_id["model_id                  <b>NOT NULL</b>"]:5  space  chunks_embedding["embedding                 <b>NOT NULL</b>"]:5
  item_models_pages_total["pages_total               <b>NOT NULL</b>"]:5  space  items_indexed_at["indexed_at                <b>NOT NULL</b>"]:5  space  chunks_page_number["page_number                   NULL"]:5
  space:5  space  items_content_hash["content_hash              <b>NOT NULL</b>"]:5  space  chunks_paragraph_index["paragraph_index               NULL"]:5
  table_orphan_items["<b>orphan_items</b>           Diagnostics"]:5  space  items_was_truncated["was_truncated             <b>NOT NULL</b>"]:5  space  chunks_start_char["start_char                    NULL"]:5
  orphan_items_item_pk["<b><u>item_pk</u></b>          PK 1/1  <b>NOT NULL¹</b>"]:5  space  items_pages_indexed["pages_indexed             <b>NOT NULL</b>"]:5  space  chunks_end_char["end_char                      NULL"]:5
  orphan_items_library_key["library_key               <b>NOT NULL</b>"]:5  space  items_pages_total["pages_total               <b>NOT NULL</b>"]:5  space  chunks_bbox["bbox                          NULL"]:5
  orphan_items_item_key["item_key                  <b>NOT NULL</b>"]:5  space  space:5  space  chunks_note_key["note_key                      NULL"]:5
  orphan_items_detected_at["detected_at               <b>NOT NULL</b>"]:5  space  table_metadata["<b>metadata</b>                  Settings"]:5  space  chunks_attachment_key["attachment_key                NULL"]:5
  orphan_items_reason["reason                    <b>NOT NULL</b>"]:5  space  metadata_key["<b><u>key</u></b>              PK 1/1      NULL²"]:5  space  space:5
  space:5  space  metadata_value["value                         NULL"]:5  space  space:5
  space:17
  legend["<b>LEGEND</b>"]:17
  key_nn["<b>NOT NULL   /   NULL</b>"]:5  meaning_nn["NOT NULL requires a non-null value. NULL means a null value is allowed."]:12
  key_rowid["<b>NOT NULL¹   ·   INTEGER PK</b>"]:5  meaning_rowid["SQLite assigns an integer when NULL is inserted."]:12
  key_nullablepk["<b>NULL²   ·   metadata.key</b>"]:5  meaning_nullablepk["Required in the logical model. SQLite allows NULL for this text key."]:12
  key_pk["<b>PK   ·   Primary key</b>"]:5  meaning_pk["Underlined fields form the key. 1/3 marks its first field of three."]:12
  key_u1["<b>U1   ·   Alternate key</b>"]:5  meaning_u1["In items, the pair (library_key, item_key) is unique."]:12
  key_fk["<b>#   ·   Foreign key</b>"]:5  meaning_fk["Each arrow points from a field marked # to items.item_pk."]:12
  key_source["<b>Zotero source keys</b>"]:5  meaning_source["Core resolves note_key and attachment_key in Zotero."]:12

  item_models_item_pk --> items_item_pk
  chunks_item_pk --> items_item_pk

  classDef bannerStyle fill:#102d41,stroke:#102d41,color:#ffffff,font-size:21px
  class banner bannerStyle
  classDef center fill:#006f66,stroke:#006f66,color:#ffffff
  class version,table_items center
  classDef note fill:#eef3f6,stroke:#eef3f6,color:#29495d
  class context note
  classDef head fill:#102d41,stroke:#102d41,color:#ffffff
  class table_item_models,table_chunks,table_orphan_items,table_metadata head
  classDef primary fill:#e1f3ef,stroke:#bcded5,color:#006458
  class item_models_item_pk,items_item_pk,chunks_item_pk,item_models_model_id,chunks_chunk_index,chunks_model_id,orphan_items_item_pk,metadata_key,key_pk primary
  classDef alt fill:#fff6e6,stroke:#ebdac4,color:#814017
  class items_library_key,items_item_key,key_nullablepk,key_u1 alt
  classDef odd fill:#ffffff,stroke:#dae4e9,color:#102d41
  class item_models_indexed_at,item_models_was_truncated,items_abstract,chunks_text_source,item_models_pages_total,items_indexed_at,chunks_page_number,items_was_truncated,chunks_start_char,items_pages_total,chunks_bbox,orphan_items_item_key,chunks_attachment_key,orphan_items_reason odd
  classDef even fill:#f4f8fa,stroke:#dae4e9,color:#102d41
  class item_models_content_hash,items_title,chunks_chunk_text,item_models_pages_indexed,items_model_id,chunks_embedding,items_content_hash,chunks_paragraph_index,items_pages_indexed,chunks_end_char,orphan_items_library_key,chunks_note_key,orphan_items_detected_at,metadata_value even
  classDef legendHead fill:#344e62,stroke:#344e62,color:#ffffff,font-size:16px
  class legend legendHead
  classDef link fill:#e3edf3,stroke:#d2e0e9,color:#19384c
  class key_nn,key_rowid,key_fk,key_source link
  classDef guide fill:#f4f7f9,stroke:#e6edf1,color:#19384c
  class meaning_nn,meaning_rowid,meaning_nullablepk,meaning_pk,meaning_u1,meaning_fk,meaning_source guide
```
