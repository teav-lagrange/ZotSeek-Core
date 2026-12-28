(module
  ;; This WebAssembly text (WAT) defines the scoring kernel for search and Similar Documents.
  ;; It computes the dot product of each candidate row with one query vector.
  (import "env" "mem" (memory $m 1))

  ;; similarity-simd.ts allocates the three regions in env.mem, a contiguous
  ;; buffer of bytes (linear memory). It fills the inputs and reads the scores.
  ;; $mat, $q and $out are byte offsets from its start. Each f32 occupies four bytes.
  (func (export "scan_f32")
    (param $mat i32)  ;; Read n contiguous rows of dim f32 values (4 * n * dim bytes).
    (param $q i32)    ;; Read one query of dim f32 values (4 * dim bytes).
    (param $out i32)  ;; Write one f32 score per row, in row order (4 * n bytes).
    (param $n i32)    ;; Number of candidate rows.
    (param $dim i32)  ;; Coordinates per row and query. Must be a positive multiple of 16.

    (local $stride i32) (local $i i32) (local $p i32) (local $j i32)
    (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128) (local $s v128)

    (local.set $stride (i32.shl (local.get $dim) (i32.const 2)))
    (block $done
      (loop $rows
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))

        ;; $p starts row $i. $j counts bytes within the row and the query.
        (local.set $p
          (i32.add
            (local.get $mat)
            (i32.mul (local.get $i) (local.get $stride))))
        (local.set $a0 (v128.const i32x4 0 0 0 0))
        (local.set $a1 (local.get $a0))
        (local.set $a2 (local.get $a0))
        (local.set $a3 (local.get $a0))
        (local.set $j (i32.const 0))

        ;; Each 128-bit vector holds four f32 values, one per lane.
        ;; The four accumulators process 16 coordinates (64 bytes per input) per iteration.
        (loop $cols
          (local.set $a0
            (f32x4.add
              (local.get $a0)
              (f32x4.mul
                (v128.load offset=0 (i32.add (local.get $p) (local.get $j)))
                (v128.load offset=0 (i32.add (local.get $q) (local.get $j))))))

          (local.set $a1
            (f32x4.add
              (local.get $a1)
              (f32x4.mul
                (v128.load offset=16 (i32.add (local.get $p) (local.get $j)))
                (v128.load offset=16 (i32.add (local.get $q) (local.get $j))))))

          (local.set $a2
            (f32x4.add
              (local.get $a2)
              (f32x4.mul
                (v128.load offset=32 (i32.add (local.get $p) (local.get $j)))
                (v128.load offset=32 (i32.add (local.get $q) (local.get $j))))))

          (local.set $a3
            (f32x4.add
              (local.get $a3)
              (f32x4.mul
                (v128.load offset=48 (i32.add (local.get $p) (local.get $j)))
                (v128.load offset=48 (i32.add (local.get $q) (local.get $j))))))

          (local.set $j (i32.add (local.get $j) (i32.const 64)))
          (br_if $cols (i32.lt_u (local.get $j) (local.get $stride))))

        ;; Combine the accumulators lane by lane as (a0 + a1) + (a2 + a3).
        ;; For the row score, add lanes 0 and 1, add lanes 2 and 3, then add
        ;; those two sums. This order matters because each f32 addition rounds.
        (local.set $s
          (f32x4.add
            (f32x4.add (local.get $a0) (local.get $a1))
            (f32x4.add (local.get $a2) (local.get $a3))))
        (f32.store
          (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 2)))
          (f32.add
            (f32.add
              (f32x4.extract_lane 0 (local.get $s))
              (f32x4.extract_lane 1 (local.get $s)))
            (f32.add
              (f32x4.extract_lane 2 (local.get $s))
              (f32x4.extract_lane 3 (local.get $s)))))

        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $rows))))
)
