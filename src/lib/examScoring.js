/**
 * Shared Exam Scoring & Answer Upsert Helpers
 * Used by /api/ujian/[id]/autosave, /api/ujian/[id]/submit, and /api/hasil (force_finish)
 */

import { generateId } from '@/lib/utils';

/**
 * Batch-upsert student answers using a single existing-answer lookup
 * followed by small parallel batches (compatible with both D1 & fallback store).
 */
export async function upsertJawabanBatch(db, sesiId, jawabanList) {
  if (!Array.isArray(jawabanList) || jawabanList.length === 0) return 0;

  const existingRows = await db.getAll(
    'SELECT id, soal_id FROM jawaban WHERE sesi_id = ?',
    [sesiId]
  );
  const existingMap = new Map((existingRows || []).map((r) => [r.soal_id, r.id]));

  const tasks = [];
  for (const j of jawabanList) {
    if (!j || !j.soal_id) continue;
    const answerVal = j.jawaban_siswa !== undefined && j.jawaban_siswa !== null ? String(j.jawaban_siswa) : '';
    const existingId = existingMap.get(j.soal_id);

    if (existingId) {
      tasks.push(() =>
        db.run(
          "UPDATE jawaban SET jawaban_siswa = ?, updated_at = datetime('now') WHERE id = ?",
          [answerVal, existingId]
        )
      );
    } else {
      const newId = generateId('jwb');
      existingMap.set(j.soal_id, newId);
      tasks.push(() =>
        db.run(
          'INSERT INTO jawaban (id, sesi_id, soal_id, jawaban_siswa) VALUES (?, ?, ?, ?)',
          [newId, sesiId, j.soal_id, answerVal]
        )
      );
    }
  }

  const CONCURRENCY = 10;
  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    await Promise.all(tasks.slice(i, i + CONCURRENCY).map((fn) => fn()));
  }

  return tasks.length;
}

/**
 * Grade all objective answers, preserve manual essay/isian answers for teacher grading,
 * compute total_nilai, and mark sesi_ujian as 'selesai'.
 */
export async function finalizeAndScoreSession(db, { sesiId, ujianId }) {
  const soalList = await db.getAll(
    `SELECT s.id, s.tipe, s.kunci_jawaban, s.bobot
     FROM soal s
     JOIN ujian_soal us ON us.soal_id = s.id
     WHERE us.ujian_id = ?`,
    [ujianId]
  );

  const jawabanSiswa = await db.getAll(
    'SELECT id, soal_id, jawaban_siswa FROM jawaban WHERE sesi_id = ?',
    [sesiId]
  );

  const jawabanMap = {};
  const existingIdSet = new Set();
  for (const j of jawabanSiswa || []) {
    jawabanMap[j.soal_id] = j.jawaban_siswa;
    existingIdSet.add(j.soal_id);
  }

  let jumlahBenar = 0;
  let jumlahSalah = 0;
  let jumlahKosong = 0;
  let nilaiBobotObjektif = 0;
  let totalBobotSemua = 0;
  let jumlahManual = 0;

  const dbTasks = [];

  for (const soal of soalList || []) {
    const bobot = Number(soal.bobot) || 1;
    totalBobotSemua += bobot;
    const jawaban = jawabanMap[soal.id];
    const isEmpty = !jawaban || String(jawaban).trim() === '';

    if (soal.tipe === 'isian' || soal.tipe === 'uraian') {
      jumlahManual++;
      if (isEmpty) {
        jumlahKosong++;
        if (existingIdSet.has(soal.id)) {
          dbTasks.push(() =>
            db.run(
              'UPDATE jawaban SET is_benar = ?, nilai_soal = ? WHERE sesi_id = ? AND soal_id = ?',
              [0, 0, sesiId, soal.id]
            )
          );
        } else {
          dbTasks.push(async () => {
            await db.run(
              'INSERT INTO jawaban (id, sesi_id, soal_id, jawaban_siswa) VALUES (?, ?, ?, ?)',
              [generateId('jwb'), sesiId, soal.id, '']
            );
            await db.run(
              'UPDATE jawaban SET is_benar = ?, nilai_soal = ? WHERE sesi_id = ? AND soal_id = ?',
              [0, 0, sesiId, soal.id]
            );
          });
        }
      } else {
        dbTasks.push(() =>
          db.run(
            'UPDATE jawaban SET is_benar = ?, nilai_soal = ? WHERE sesi_id = ? AND soal_id = ?',
            [null, null, sesiId, soal.id]
          )
        );
      }
      continue;
    }

    // Objective questions (pg & benar_salah)
    if (isEmpty) {
      jumlahKosong++;
      if (existingIdSet.has(soal.id)) {
        dbTasks.push(() =>
          db.run(
            'UPDATE jawaban SET is_benar = ?, nilai_soal = ? WHERE sesi_id = ? AND soal_id = ?',
            [0, 0, sesiId, soal.id]
          )
        );
      }
      continue;
    }

    let isBenar = false;
    if (soal.kunci_jawaban) {
      isBenar = String(jawaban).trim().toLowerCase() === String(soal.kunci_jawaban).trim().toLowerCase();
    }

    if (isBenar) {
      jumlahBenar++;
      nilaiBobotObjektif += bobot;
    } else {
      jumlahSalah++;
    }

    dbTasks.push(() =>
      db.run(
        'UPDATE jawaban SET is_benar = ?, nilai_soal = ? WHERE sesi_id = ? AND soal_id = ?',
        [isBenar ? 1 : 0, isBenar ? bobot : 0, sesiId, soal.id]
      )
    );
  }

  const CONCURRENCY = 10;
  for (let i = 0; i < dbTasks.length; i += CONCURRENCY) {
    await Promise.all(dbTasks.slice(i, i + CONCURRENCY).map((fn) => fn()));
  }

  const totalNilai =
    totalBobotSemua > 0 ? Math.round((nilaiBobotObjektif / totalBobotSemua) * 100 * 100) / 100 : 0;

  await db.run(
    `UPDATE sesi_ujian SET 
      status = 'selesai',
      waktu_selesai = datetime('now'),
      total_nilai = ?,
      jumlah_benar = ?,
      jumlah_salah = ?,
      jumlah_kosong = ?
     WHERE id = ?`,
    [totalNilai, jumlahBenar, jumlahSalah, jumlahKosong, sesiId]
  );

  return {
    total_nilai: totalNilai,
    jumlah_benar: jumlahBenar,
    jumlah_salah: jumlahSalah,
    jumlah_kosong: jumlahKosong,
    total_soal: (soalList || []).length,
    jumlah_manual: jumlahManual,
    menunggu_koreksi: jumlahManual > 0,
  };
}
