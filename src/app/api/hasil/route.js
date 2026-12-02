/**
 * Results API
 * GET /api/hasil - Get exam results
 */

import { getDB } from '@/lib/db';
import { requireAuth, requireRole, authErrorResponse } from '@/lib/auth';
import { apiResponse, apiError, generateId } from '@/lib/utils';
import { finalizeAndScoreSession } from '@/lib/examScoring';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request) {
  try {
    const user = await requireAuth(request);
    const db = getDB();
    const { searchParams } = new URL(request.url);
    const ujianId = searchParams.get('ujian_id');
    const sesiId = searchParams.get('sesi_id');

    if (user.role === 'guru' || user.role === 'superadmin') {
      if (sesiId) {
        // Get specific student session and answers
        const sesi = await db.getOne(
          `SELECT su.*, u.nama, u.username, u.kelas, u.no_absen, u.foto_profil,
                  uj.judul as ujian_judul, uj.mata_pelajaran, uj.kkm, uj.durasi_menit, uj.guru_id,
                  guru.nama as guru_nama,
                  guru.tanda_tangan as guru_tanda_tangan
           FROM sesi_ujian su
           JOIN users u ON u.id = su.siswa_id
           JOIN ujian uj ON uj.id = su.ujian_id
           LEFT JOIN users guru ON guru.id = uj.guru_id
           WHERE su.id = ?`,
          [sesiId]
        );

        if (!sesi) {
          return apiError('Sesi ujian tidak ditemukan', 404);
        }

        if (user.role === 'guru' && sesi.guru_id && sesi.guru_id !== user.id) {
          return apiError('Anda tidak memiliki akses ke sesi ujian ini', 403);
        }

        let listJawaban = await db.getAll(
          `SELECT 
            s.id as soal_id,
            s.pertanyaan,
            s.tipe,
            s.pilihan_a,
            s.pilihan_b,
            s.pilihan_c,
            s.pilihan_d,
            s.pilihan_e,
            s.kunci_jawaban,
            s.bobot,
            us.urutan,
            j.id as jawaban_id,
            j.jawaban_siswa,
            j.is_benar,
            j.nilai_soal
           FROM ujian_soal us
           JOIN soal s ON s.id = us.soal_id
           LEFT JOIN jawaban j ON j.soal_id = s.id AND j.sesi_id = ?
           WHERE us.ujian_id = ?
           ORDER BY us.urutan ASC`,
          [sesiId, sesi.ujian_id]
        );

        const logs = await db.getAll(
          `SELECT * FROM audit_log WHERE sesi_id = ? ORDER BY timestamp DESC`,
          [sesiId]
        );

        if (sesi.urutan_soal) {
          try {
            const idOrder = JSON.parse(sesi.urutan_soal);
            if (Array.isArray(idOrder) && idOrder.length > 0) {
              const jMap = new Map(listJawaban.map(j => [j.soal_id, j]));
              const ordered = [];
              for (const qId of idOrder) {
                if (jMap.has(qId)) {
                  ordered.push(jMap.get(qId));
                  jMap.delete(qId);
                }
              }
              for (const rem of jMap.values()) {
                ordered.push(rem);
              }
              listJawaban = ordered;
            }
          } catch (_) {}
        }

        return apiResponse({
          sesi,
          jawaban: listJawaban,
          logs,
        });
      }

      if (ujianId) {
        // Get detailed results for specific exam
        const results = await db.getAll(
          `SELECT su.*, u.nama, u.kelas, u.no_absen, u.username, u.foto_profil,
            (SELECT COUNT(*) FROM audit_log al WHERE al.sesi_id = su.id) as total_pelanggaran,
            (SELECT COUNT(*) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = su.ujian_id AND s.tipe IN ('uraian', 'isian')) as total_soal_manual,
            (SELECT COUNT(*) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = su.ujian_id AND s.tipe NOT IN ('uraian', 'isian')) as total_soal_pg,
            (SELECT COUNT(*) FROM ujian_soal us 
               JOIN soal s ON s.id = us.soal_id 
               LEFT JOIN jawaban j ON j.soal_id = s.id AND j.sesi_id = su.id 
             WHERE us.ujian_id = su.ujian_id 
               AND s.tipe IN ('uraian', 'isian') 
               AND j.nilai_soal IS NULL
            ) as manual_belum_dikoreksi,
            (SELECT COUNT(*) FROM ujian_soal us 
               JOIN soal s ON s.id = us.soal_id 
               JOIN jawaban j ON j.soal_id = s.id AND j.sesi_id = su.id 
             WHERE us.ujian_id = su.ujian_id 
               AND s.tipe IN ('uraian', 'isian') 
               AND j.nilai_soal IS NOT NULL
            ) as manual_sudah_dikoreksi,
            (SELECT COUNT(*) FROM jawaban j 
               JOIN soal s ON s.id = j.soal_id 
             WHERE j.sesi_id = su.id 
               AND s.tipe NOT IN ('uraian', 'isian') 
               AND j.is_benar = 1
            ) as pg_benar,
            (SELECT COUNT(*) FROM jawaban j 
               JOIN soal s ON s.id = j.soal_id 
             WHERE j.sesi_id = su.id 
               AND s.tipe NOT IN ('uraian', 'isian') 
               AND j.is_benar = 0 
               AND j.jawaban_siswa IS NOT NULL 
               AND TRIM(j.jawaban_siswa) != ''
            ) as pg_salah,
            (SELECT COUNT(*) FROM ujian_soal us
               JOIN soal s ON s.id = us.soal_id
               LEFT JOIN jawaban j ON j.soal_id = s.id AND j.sesi_id = su.id
             WHERE us.ujian_id = su.ujian_id
               AND s.tipe NOT IN ('uraian', 'isian')
               AND (j.jawaban_siswa IS NULL OR TRIM(j.jawaban_siswa) = '')
            ) as pg_kosong,
            (SELECT ROUND(COALESCE(SUM(j.nilai_soal), 0), 1) FROM jawaban j 
               JOIN soal s ON s.id = j.soal_id 
             WHERE j.sesi_id = su.id 
               AND s.tipe IN ('uraian', 'isian')
            ) as total_skor_essay,
            (SELECT COALESCE(SUM(s.bobot), 0) FROM soal s 
               JOIN ujian_soal us ON us.soal_id = s.id 
             WHERE us.ujian_id = su.ujian_id 
               AND s.tipe IN ('uraian', 'isian')
            ) as total_bobot_essay,
            (SELECT COALESCE(SUM(s.bobot), 0) FROM soal s 
               JOIN ujian_soal us ON us.soal_id = s.id 
             WHERE us.ujian_id = su.ujian_id 
               AND s.tipe NOT IN ('uraian', 'isian')
            ) as total_bobot_pg
           FROM sesi_ujian su
           JOIN users u ON u.id = su.siswa_id
           WHERE su.ujian_id = ?
           ORDER BY CASE WHEN u.no_absen IS NOT NULL AND u.no_absen != '' THEN CAST(u.no_absen AS INTEGER) ELSE 9999 END ASC, u.nama ASC`,
          [ujianId]
        );

        const ujian = await db.getOne(
          `SELECT uj.*, u.nama as guru_nama, u.nama as nama_guru, u.username as guru_username, u.tanda_tangan as guru_tanda_tangan,
            (SELECT COUNT(*) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = uj.id AND s.tipe IN ('uraian', 'isian')) as total_soal_manual,
            (SELECT COUNT(*) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = uj.id AND s.tipe NOT IN ('uraian', 'isian')) as total_soal_pg,
            (SELECT COALESCE(SUM(s.bobot), 0) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = uj.id AND s.tipe IN ('uraian', 'isian')) as total_bobot_essay,
            (SELECT COALESCE(SUM(s.bobot), 0) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = uj.id AND s.tipe NOT IN ('uraian', 'isian')) as total_bobot_pg
           FROM ujian uj
           LEFT JOIN users u ON u.id = uj.guru_id
           WHERE uj.id = ?`,
          [ujianId]
        );

        // Statistics
        const selesai = results.filter(r => r.status === 'selesai');
        const nilaiArr = selesai.map(r => r.total_nilai).filter(n => n !== null);
        const totalSoalManual = Number(ujian?.total_soal_manual) || (results.length > 0 ? (Number(results[0].total_soal_manual) || 0) : 0);
        const totalSoalPg = Number(ujian?.total_soal_pg) || (results.length > 0 ? (Number(results[0].total_soal_pg) || 0) : 0);
        const totalBobotEssay = Number(ujian?.total_bobot_essay) || (results.length > 0 ? (Number(results[0].total_bobot_essay) || 0) : 0);
        const totalBobotPg = Number(ujian?.total_bobot_pg) || (results.length > 0 ? (Number(results[0].total_bobot_pg) || 0) : 0);
        const perluKoreksi = selesai.filter(r => totalSoalManual > 0 && (Number(r.manual_belum_dikoreksi) || 0) > 0).length;
        const sudahKoreksi = selesai.filter(r => totalSoalManual > 0 && (Number(r.manual_belum_dikoreksi) || 0) === 0).length;

        const stats = {
          total_peserta: results.length,
          total_selesai: selesai.length,
          total_berlangsung: results.filter(r => r.status === 'berlangsung').length,
          total_ditangguhkan: results.filter(r => r.status === 'ditangguhkan').length,
          rata_rata: nilaiArr.length > 0 ? Math.round(nilaiArr.reduce((a, b) => a + b, 0) / nilaiArr.length * 100) / 100 : 0,
          nilai_tertinggi: nilaiArr.length > 0 ? Math.max(...nilaiArr) : 0,
          nilai_terendah: nilaiArr.length > 0 ? Math.min(...nilaiArr) : 0,
          lulus_kkm: selesai.filter(r => r.total_nilai >= (ujian?.kkm || 75)).length,
          tidak_lulus: selesai.filter(r => r.total_nilai < (ujian?.kkm || 75)).length,
          total_soal_manual: totalSoalManual,
          total_soal_pg: totalSoalPg,
          total_bobot_essay: totalBobotEssay,
          total_bobot_pg: totalBobotPg,
          perlu_koreksi: perluKoreksi,
          sudah_koreksi: sudahKoreksi,
        };

        let allJawaban = [];
        if (searchParams.get('all_jawaban') === '1') {
          allJawaban = await db.getAll(
            `SELECT j.sesi_id, j.soal_id, j.jawaban_siswa, j.is_benar, j.nilai_soal,
                    s.tipe, s.kunci_jawaban, s.bobot, us.urutan
             FROM jawaban j
             JOIN ujian_soal us ON us.soal_id = j.soal_id AND us.ujian_id = ?
             JOIN soal s ON s.id = j.soal_id
             WHERE j.sesi_id IN (SELECT id FROM sesi_ujian WHERE ujian_id = ?)
             ORDER BY us.urutan ASC`,
            [ujianId, ujianId]
          );
        }

        return apiResponse({ results, ujian, stats, allJawaban });
      }

      // Overview of all exams: superadmin sees ALL exams across all teachers!
      let exams = [];
      if (user.role === 'superadmin') {
        exams = await db.getAll(
          `SELECT u.*, 
            g.nama as nama_guru,
            g.nama as guru_nama,
            g.username as guru_username,
            g.tanda_tangan as guru_tanda_tangan,
            (SELECT COUNT(*) FROM sesi_ujian s WHERE s.ujian_id = u.id) as total_peserta,
            (SELECT COUNT(*) FROM sesi_ujian s WHERE s.ujian_id = u.id AND s.status = 'selesai') as peserta_selesai,
            (SELECT AVG(s.total_nilai) FROM sesi_ujian s WHERE s.ujian_id = u.id AND s.status = 'selesai') as rata_rata
           FROM ujian u
           LEFT JOIN users g ON g.id = u.guru_id
           ORDER BY u.created_at DESC`
        );
      } else {
        exams = await db.getAll(
          `SELECT u.*, 
            (SELECT COUNT(*) FROM sesi_ujian s WHERE s.ujian_id = u.id) as total_peserta,
            (SELECT COUNT(*) FROM sesi_ujian s WHERE s.ujian_id = u.id AND s.status = 'selesai') as peserta_selesai,
            (SELECT AVG(s.total_nilai) FROM sesi_ujian s WHERE s.ujian_id = u.id AND s.status = 'selesai') as rata_rata
           FROM ujian u WHERE u.guru_id = ?
           ORDER BY u.created_at DESC`,
          [user.id]
        );
      }
      return apiResponse({ exams });
    }

    // Student results with manual grading status
    const results = await db.getAll(
      `SELECT su.*, uj.judul, uj.mata_pelajaran, uj.kkm, uj.tampilkan_nilai,
        (SELECT COUNT(*) FROM soal s JOIN ujian_soal us ON us.soal_id = s.id WHERE us.ujian_id = su.ujian_id AND s.tipe IN ('isian', 'uraian')) as jumlah_manual,
        (SELECT COUNT(*) FROM jawaban j JOIN soal s ON s.id = j.soal_id WHERE j.sesi_id = su.id AND s.tipe IN ('isian', 'uraian') AND j.nilai_soal IS NOT NULL) as jumlah_terkoreksi_manual
       FROM sesi_ujian su
       JOIN ujian uj ON uj.id = su.ujian_id
       WHERE su.siswa_id = ? AND su.status = 'selesai'
       ORDER BY su.waktu_selesai DESC`,
      [user.id]
    );

    // Filter results according to teacher's visibility settings and manual grading progress
    const filteredResults = results.map(r => {
      const jmlManual = Number(r.jumlah_manual) || 0;
      const jmlTerkoreksi = Number(r.jumlah_terkoreksi_manual) || 0;
      const menungguKoreksi = jmlManual > 0 && jmlTerkoreksi < jmlManual;

      if (!r.tampilkan_nilai) {
        return {
          ...r,
          total_nilai: null,
          jumlah_benar: null,
          jumlah_salah: null,
          menunggu_koreksi: menungguKoreksi,
        };
      }
      return {
        ...r,
        menunggu_koreksi: menungguKoreksi,
      };
    });

    return apiResponse({ results: filteredResults });
  } catch (error) {
    if (error.message === 'UNAUTHORIZED' || error.message === 'FORBIDDEN') {
      return authErrorResponse(error);
    }
    console.error('Get results error:', error);
    return apiError('Gagal memuat hasil', 500);
  }
}

export async function PATCH(request) {
  try {
    const user = await requireRole(request, 'guru');

    const body = await request.json();
    const { sesi_id, siswa_id, ujian_id, action } = body;

    const db = getDB();

    if (action === 'unfreeze') {
      if (!sesi_id && (!siswa_id || !ujian_id)) {
        return apiError('sesi_id atau siswa_id & ujian_id wajib diisi', 400);
      }

      if (sesi_id) {
        await db.run(
          "UPDATE sesi_ujian SET status = 'berlangsung', jumlah_pelanggaran = 0 WHERE id = ?",
          [sesi_id]
        );
      } else {
        await db.run(
          "UPDATE sesi_ujian SET status = 'berlangsung', jumlah_pelanggaran = 0 WHERE siswa_id = ? AND ujian_id = ?",
          [siswa_id, ujian_id]
        );
      }
      return apiResponse({ success: true, message: 'Sesi berhasil dipulihkan' });
    }

    if (action === 'force_finish') {
      if (!sesi_id) {
        return apiError('sesi_id wajib diisi', 400);
      }

      const targetSesi = await db.getOne(
        'SELECT id, ujian_id, status FROM sesi_ujian WHERE id = ?',
        [sesi_id]
      );
      if (!targetSesi) {
        return apiError('Sesi ujian tidak ditemukan', 404);
      }

      const targetUjian = await db.getOne(
        'SELECT id, guru_id FROM ujian WHERE id = ?',
        [targetSesi.ujian_id]
      );
      if (user.role !== 'superadmin' && targetUjian?.guru_id && targetUjian.guru_id !== user.id) {
        return apiError('Anda tidak memiliki akses ke sesi ujian ini', 403);
      }

      const hasil = await finalizeAndScoreSession(db, {
        sesiId: targetSesi.id,
        ujianId: targetSesi.ujian_id,
      });

      return apiResponse({
        success: true,
        message: 'Sesi ujian berhasil diselesaikan dan nilai dihitung dari jawaban tersimpan.',
        hasil,
      });
    }

    if (action === 'koreksi_soal') {
      const { jawaban_id, soal_id, is_benar, nilai_soal } = body;
      const score = Math.max(0, Number(nilai_soal) || 0);
      const isCorrect = is_benar !== undefined ? (is_benar ? 1 : 0) : (score > 0 ? 1 : 0);
      let jId = jawaban_id;

      if (!jId) {
        if (!soal_id) {
          return apiError('soal_id atau jawaban_id wajib disertakan', 400);
        }
        jId = generateId('jwb');
        await db.run(
          `INSERT INTO jawaban (id, sesi_id, soal_id, jawaban_siswa, is_benar, nilai_soal) VALUES (?, ?, ?, '', ?, ?)`,
          [jId, sesi_id, soal_id, isCorrect, score]
        );
      } else {
        await db.run(
          `UPDATE jawaban SET is_benar = ?, nilai_soal = ?, updated_at = datetime('now') WHERE id = ?`,
          [isCorrect, score, jId]
        );
      }

      // Recalculate session totals
      const allAnswers = await db.getAll(
        `SELECT j.is_benar, j.nilai_soal, j.jawaban_siswa, s.tipe, s.bobot 
         FROM jawaban j 
         JOIN soal s ON s.id = j.soal_id
         WHERE j.sesi_id = ?`,
        [sesi_id]
      );
      const totalBobotRes = await db.getOne(
        `SELECT SUM(s.bobot) as total_bobot 
         FROM ujian_soal us 
         JOIN soal s ON s.id = us.soal_id 
         WHERE us.ujian_id = (SELECT ujian_id FROM sesi_ujian WHERE id = ?)`,
        [sesi_id]
      );
      const totalBobot = totalBobotRes?.total_bobot || 100;
      let sumNilai = 0;
      let benar = 0;
      let salah = 0;
      let kosong = 0;
      for (const a of allAnswers) {
        const isEssay = a.tipe === 'uraian' || a.tipe === 'isian';
        const ansScore = Number(a.nilai_soal) || 0;
        sumNilai += ansScore;

        if (isEssay) {
          if (!a.jawaban_siswa || a.jawaban_siswa.trim() === '') {
            kosong++;
          } else if (ansScore >= (a.bobot || 1)) {
            benar++;
          } else {
            salah++;
          }
        } else {
          if (!a.jawaban_siswa || a.jawaban_siswa.trim() === '') {
            kosong++;
          } else if (a.is_benar === 1) {
            benar++;
          } else {
            salah++;
          }
        }
      }
      const finalScore = totalBobot > 0 ? Math.round((sumNilai / totalBobot) * 100 * 100) / 100 : 0;
      await db.run(
        `UPDATE sesi_ujian SET total_nilai = ?, jumlah_benar = ?, jumlah_salah = ?, jumlah_kosong = ? WHERE id = ?`,
        [finalScore, benar, salah, kosong, sesi_id]
      );
      return apiResponse({ 
        success: true, 
        jawaban_id: jId,
        nilai_soal: score,
        is_benar: isCorrect,
        total_nilai: finalScore, 
        jumlah_benar: benar, 
        jumlah_salah: salah, 
        jumlah_kosong: kosong 
      });
    }

    return apiError('Aksi tidak valid', 400);
  } catch (error) {
    console.error('PATCH /api/hasil error:', error);
    if (error.message === 'UNAUTHORIZED' || error.message === 'FORBIDDEN') {
      return authErrorResponse(error);
    }
    return apiError(error.message || 'Gagal memperbarui status sesi', 500);
  }
}

