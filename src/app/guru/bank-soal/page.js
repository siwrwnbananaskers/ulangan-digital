'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import Navbar from '@/components/Navbar';
import { useAuth } from '@/hooks/useAuth';
import * as XLSX from 'xlsx-js-style';
import { downloadSoalTemplateFile } from '@/lib/generateSoalTemplate';
import UpgradeModal from '@/components/UpgradeModal';
import ConfirmModal, { useConfirmDialog } from '@/components/ConfirmModal';

import JSZip from 'jszip';

const TIPE_SOAL = [
  { value: 'pg', label: 'Pilihan Ganda' },
  { value: 'isian', label: 'Isian Singkat' },
  { value: 'benar_salah', label: 'Benar/Salah' },
  { value: 'uraian', label: 'Uraian' },
];

/**
 * Compresses an image Data URL using an offscreen canvas so Excel-embedded
 * screenshots/diagrams stay lightweight (< ~120 KB) for API & Cloudflare D1.
 */
function compressImageDataUrl(dataUrl, maxDim = 1100, quality = 0.82) {
  return new Promise((resolve) => {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      resolve(dataUrl);
      return;
    }
    if (dataUrl.startsWith('data:image/svg')) {
      resolve(dataUrl);
      return;
    }

    const img = new Image();
    img.onload = () => {
      try {
        let width = img.width;
        let height = img.height;
        const needsResize = width > maxDim || height > maxDim;
        const isAlreadyCompact = !needsResize && dataUrl.length <= 120000;

        if (isAlreadyCompact) {
          resolve(dataUrl);
          return;
        }

        if (needsResize) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        // Fill white background so transparent PNGs do not turn black when encoded as JPEG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const compressed = canvas.toDataURL('image/jpeg', quality);
        resolve(compressed.length < dataUrl.length ? compressed : dataUrl);
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/**
 * Extracts embedded images directly from an Excel (.xlsx) file using JSZip.
 * Supports:
 * - Standard Excel drawings (xl/drawings/drawing*.xml)
 * - WPS / Excel 365 cellimages (xl/cellimages.xml)
 * - Microsoft Excel 365 Place-in-Cell richData (xl/richData/*)
 */
async function extractEmbeddedImagesFromExcel(arrayBuffer, targetSheetName = '') {
  const imagesByRow = {};
  const mediaFiles = {};
  const allMediaList = [];

  try {
    const zip = await JSZip.loadAsync(arrayBuffer);

    // 1. Read & compress all image files in xl/media/ once per media entry
    const mediaFolder = zip.folder('xl/media');
    if (mediaFolder) {
      const mediaEntries = [];
      mediaFolder.forEach((relativePath, file) => {
        mediaEntries.push({ path: relativePath, file });
      });

      mediaEntries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

      for (const entry of mediaEntries) {
        const ext = entry.path.split('.').pop()?.toLowerCase() || 'png';
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
                   : ext === 'png' ? 'image/png'
                   : ext === 'webp' ? 'image/webp'
                   : ext === 'gif' ? 'image/gif'
                   : 'image/png';
        const base64 = await entry.file.async('base64');
        const rawDataUrl = `data:${mime};base64,${base64}`;
        const dataUrl = await compressImageDataUrl(rawDataUrl, 1100, 0.82);
        mediaFiles[entry.path] = dataUrl;
        mediaFiles[`../media/${entry.path}`] = dataUrl;
        mediaFiles[`media/${entry.path}`] = dataUrl;
        allMediaList.push({ name: entry.path, dataUrl });
      }
    }

    if (allMediaList.length === 0) {
      return imagesByRow;
    }

    // 1b. Resolve target worksheet XML & its specific drawing XML (avoid multi-sheet collisions)
    let targetSheetPath = null;
    let targetDrawingPath = null;
    try {
      const wbXmlFile = zip.file('xl/workbook.xml');
      const wbRelsFile = zip.file('xl/_rels/workbook.xml.rels');
      if (wbXmlFile && wbRelsFile) {
        const wbXml = await wbXmlFile.async('string');
        const wbRels = await wbRelsFile.async('string');

        const sheetRelsById = {};
        const wbRelTagRegex = /<Relationship\b([^>]*)>/gi;
        let m;
        while ((m = wbRelTagRegex.exec(wbRels)) !== null) {
          const attrs = m[1];
          const idMatch = /\bId="([^"]+)"/i.exec(attrs);
          const targetMatch = /\bTarget="([^"]+)"/i.exec(attrs);
          if (idMatch && targetMatch) {
            const target = targetMatch[1].replace(/^\/?xl\//, '');
            sheetRelsById[idMatch[1]] = `xl/${target}`;
          }
        }

        const sheetTagRegex = /<sheet\b([^>]*)>/gi;
        let firstSheetPath = null;
        while ((m = sheetTagRegex.exec(wbXml)) !== null) {
          const attrs = m[1];
          const nameMatch = /\bname="([^"]+)"/i.exec(attrs);
          const ridMatch = /\br:id="([^"]+)"/i.exec(attrs);
          if (!ridMatch) continue;
          const sPath = sheetRelsById[ridMatch[1]];
          if (!firstSheetPath && sPath) firstSheetPath = sPath;
          if (targetSheetName && nameMatch?.[1] === targetSheetName && sPath) {
            targetSheetPath = sPath;
            break;
          }
        }
        if (!targetSheetPath) targetSheetPath = firstSheetPath;

        if (targetSheetPath) {
          const sheetFileName = targetSheetPath.split('/').pop();
          const sheetRelsPath = `xl/worksheets/_rels/${sheetFileName}.rels`;
          const sRelsFile = zip.file(sheetRelsPath);
          if (sRelsFile) {
            const sRelsXml = await sRelsFile.async('string');
            const sRelTagRegex = /<Relationship\b([^>]*)>/gi;
            let srm;
            while ((srm = sRelTagRegex.exec(sRelsXml)) !== null) {
              const attrs = srm[1];
              if (!/\bType="[^"]*\/drawing"/i.test(attrs)) continue;
              const targetMatch = /\bTarget="([^"]+)"/i.exec(attrs);
              if (targetMatch) {
                const cleaned = targetMatch[1].replace(/^(\.\.\/)+/, '').replace(/^\/?xl\//, '');
                targetDrawingPath = `xl/${cleaned}`;
                break;
              }
            }
          }
        }
      }
    } catch (_) {
      // fallback to scanning drawings
    }

    // 2. Parse relationships per drawing / cellimages file (avoid rId collisions across files)
    const relsByFile = {};
    const globalRelsMap = {};
    const relsFiles = Object.keys(zip.files).filter((k) =>
      (k.includes('drawings/_rels/') || k.includes('cellimages') || k.includes('richValueRel')) && k.endsWith('.rels')
    );

    for (const relsFile of relsFiles) {
      try {
        const xmlStr = await zip.file(relsFile).async('string');
        const ownerPath = relsFile.replace('/_rels/', '/').replace(/\.rels$/, '');
        relsByFile[ownerPath] = {};
        const regex = /<Relationship\b([^>]*)>/gi;
        let m;
        while ((m = regex.exec(xmlStr)) !== null) {
          const attrs = m[1];
          const idMatch = /\bId="([^"]+)"/i.exec(attrs);
          const targetMatch = /\bTarget="([^"]+)"/i.exec(attrs);
          if (!idMatch || !targetMatch) continue;
          const rId = idMatch[1];
          const target = targetMatch[1].replace(/^.*media\//, '');
          relsByFile[ownerPath][rId] = target;
          globalRelsMap[rId] = target;
        }
      } catch (_) {
        // ignore
      }
    }

    // 3. Parse drawings XML (xl/drawings/drawing*.xml)
    const drawingFiles = targetDrawingPath && zip.file(targetDrawingPath)
      ? [targetDrawingPath]
      : Object.keys(zip.files).filter((k) => k.startsWith('xl/drawings/drawing') && k.endsWith('.xml'));

    for (const dFile of drawingFiles) {
      try {
        const xmlStr = await zip.file(dFile).async('string');
        const fileRels = relsByFile[dFile] || globalRelsMap;
        const anchorRegex = /<xdr:(?:twoCellAnchor|oneCellAnchor)[^>]*>([\s\S]*?)<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/gi;
        let aMatch;
        while ((aMatch = anchorRegex.exec(xmlStr)) !== null) {
          const block = aMatch[1];
          const rowMatch = /<xdr:from>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/i.exec(block);
          const embedMatch = /<a:blip[^>]*r:embed="([^"]+)"/i.exec(block);

          if (rowMatch && embedMatch) {
            const rowIdx = parseInt(rowMatch[1], 10);
            const rId = embedMatch[1];
            const mediaTarget = fileRels[rId] || globalRelsMap[rId];
            if (mediaTarget && mediaFiles[mediaTarget]) {
              imagesByRow[rowIdx] = mediaFiles[mediaTarget];
            } else if (allMediaList.length > 0) {
              const num = parseInt(rId.replace(/\D/g, ''), 10) - 1;
              if (num >= 0 && num < allMediaList.length) {
                imagesByRow[rowIdx] = allMediaList[num].dataUrl;
              }
            }
          }
        }
      } catch (_) {
        // ignore
      }
    }

    // 4. Parse In-Cell Images (WPS / older format: xl/cellimages.xml)
    const cellImagesFile = zip.file('xl/cellimages.xml');
    if (cellImagesFile) {
      try {
        const xmlStr = await cellImagesFile.async('string');
        const cellRels = relsByFile['xl/cellimages.xml'] || globalRelsMap;
        const cellImgRegex = /<etc:cellImage[^>]*>([\s\S]*?)<\/etc:cellImage>/gi;
        let cMatch;
        let cIdx = 0;
        while ((cMatch = cellImgRegex.exec(xmlStr)) !== null) {
          const cBlock = cMatch[1];
          const embedMatch = /<a:blip[^>]*r:embed="([^"]+)"/i.exec(cBlock);
          if (embedMatch) {
            const rId = embedMatch[1];
            const mediaTarget = cellRels[rId] || globalRelsMap[rId];
            const dataUrl = mediaFiles[mediaTarget] || allMediaList[cIdx]?.dataUrl;
            if (dataUrl && imagesByRow[cIdx + 1] === undefined) {
              imagesByRow[cIdx + 1] = dataUrl;
            }
          }
          cIdx++;
        }
      } catch (_) {
        // ignore
      }
    }

    // 5. Parse Microsoft Excel 365 "Place in Cell" images (xl/richData/*)
    const sheetXmlFile = targetSheetPath ? zip.file(targetSheetPath) : zip.file('xl/worksheets/sheet1.xml');
    const richValFile = zip.file('xl/richData/rdrichvalue.xml');
    const richRelFile = zip.file('xl/richData/richValueRel.xml');
    if (sheetXmlFile && richValFile && richRelFile) {
      try {
        const sheetXml = await sheetXmlFile.async('string');
        const richValXml = await richValFile.async('string');
        const richRelXml = await richRelFile.async('string');
        const metaFile = zip.file('xl/metadata.xml');
        const metaXml = metaFile ? await metaFile.async('string') : '';
        const richRels = relsByFile['xl/richData/richValueRel.xml'] || globalRelsMap;

        // Map richValueRel index -> media dataUrl
        const relTargets = [];
        const relTagRegex = /<rel[^>]*r:id="([^"]+)"/gi;
        let rm;
        while ((rm = relTagRegex.exec(richRelXml)) !== null) {
          const target = richRels[rm[1]] || globalRelsMap[rm[1]];
          relTargets.push(target ? mediaFiles[target] : null);
        }

        // Map richValue index -> rel index
        const rvToDataUrl = [];
        const rvRegex = /<rv[^>]*>([\s\S]*?)<\/rv>/gi;
        let rvm;
        while ((rvm = rvRegex.exec(richValXml)) !== null) {
          const vMatch = /<v>(\d+)<\/v>/i.exec(rvm[1]);
          const relIdx = vMatch ? parseInt(vMatch[1], 10) : -1;
          rvToDataUrl.push(relIdx >= 0 ? relTargets[relIdx] || null : null);
        }

        // Map valueMetadata bk index (1-based vm) -> richValue index
        const vmToRv = [];
        const vmSectionMatch = /<valueMetadata[^>]*>([\s\S]*?)<\/valueMetadata>/i.exec(metaXml);
        if (vmSectionMatch) {
          const bkRegex = /<bk[^>]*>[\s\S]*?<rc[^>]*v="(\d+)"/gi;
          let bkm;
          while ((bkm = bkRegex.exec(vmSectionMatch[1])) !== null) {
            vmToRv.push(parseInt(bkm[1], 10));
          }
        }

        // Match cells with vm="..." in target worksheet (attribute-order independent)
        const cellTagRegex = /<c\b([^>]*)>/gi;
        let cm;
        while ((cm = cellTagRegex.exec(sheetXml)) !== null) {
          const attrs = cm[1];
          const vmMatch = /\bvm="(\d+)"/i.exec(attrs);
          if (!vmMatch) continue;
          const refMatch = /\br="[A-Z]+(\d+)"/i.exec(attrs);
          if (!refMatch) continue;
          const rowIdx = parseInt(refMatch[1], 10) - 1; // 0-indexed row
          const vmNum = parseInt(vmMatch[1], 10) - 1;
          const rvIdx = vmToRv.length > vmNum ? vmToRv[vmNum] : vmNum;
          const dataUrl = rvToDataUrl[rvIdx];
          if (dataUrl && imagesByRow[rowIdx] === undefined) {
            imagesByRow[rowIdx] = dataUrl;
          }
        }
      } catch (_) {
        // ignore
      }
    }

    imagesByRow._hasRowMappings = Object.keys(imagesByRow).some((k) => !k.startsWith('_'));
    imagesByRow._allMedia = allMediaList;
  } catch (err) {
    console.warn('Error reading embedded images from Excel ZIP:', err);
  }

  return imagesByRow;
}

export default function BankSoal() {
  const { user, loading: authLoading, logout, authFetch } = useAuth('guru');
  const { dialogState, confirm: showConfirm, handleConfirm, handleClose } = useConfirmDialog();
  const [allSoal, setAllSoal] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingSoal, setEditingSoal] = useState(null);
  const [filterMapel, setFilterMapel] = useState('');
  const [filterTipe, setFilterTipe] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const ITEMS_PER_PAGE = 20;
  const [switchPopup, setSwitchPopup] = useState(null);
  const switchPopupTimerRef = useRef(null);
  const [showDeleteMapelModal, setShowDeleteMapelModal] = useState(false);
  const [deleteTargetMapel, setDeleteTargetMapel] = useState('');
  const [deletingMapel, setDeletingMapel] = useState(false);
  const [alert, setAlert] = useState(null);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [upgradeMsg, setUpgradeMsg] = useState('');

  // Import Excel States
  const [showImportModal, setShowImportModal] = useState(false);
  const [importDefaultMapel, setImportDefaultMapel] = useState('');
  const [excelFileName, setExcelFileName] = useState('');
  const [excelParsedSoal, setExcelParsedSoal] = useState([]);
  const [excelError, setExcelError] = useState(null);
  const [importProcessing, setImportProcessing] = useState(false);
  const [importProgress, setImportProgress] = useState(null);
  const [lightboxImage, setLightboxImage] = useState(null);

  const [form, setForm] = useState({
    mata_pelajaran: '',
    tipe: 'pg',
    pertanyaan: '',
    gambar: '',
    pilihan_a: '',
    pilihan_b: '',
    pilihan_c: '',
    pilihan_d: '',
    pilihan_e: '',
    kunci_jawaban: '',
    bobot: 1,
  });

  const handleImageUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setAlert({ type: 'danger', message: 'Berkas harus berupa gambar (JPG, PNG, WEBP, GIF, SVG)' });
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setAlert({ type: 'danger', message: 'Ukuran berkas gambar maksimal 5 MB' });
      return;
    }

    const reader = new FileReader();
    reader.onload = async (event) => {
      const dataUrl = event.target.result;
      const optimized = await compressImageDataUrl(dataUrl, 1200, 0.88);
      setForm((prev) => ({ ...prev, gambar: optimized }));
    };
    reader.readAsDataURL(file);
  };

  useEffect(() => {
    if (!user) return;
    loadSoal();
  }, [user]);

  useEffect(() => {
    return () => {
      if (switchPopupTimerRef.current) {
        clearTimeout(switchPopupTimerRef.current);
      }
    };
  }, []);

  const loadSoal = async () => {
    try {
      const res = await authFetch(`/api/soal?_t=${Date.now()}`);
      const data = await res.json();
      const list = data.soal || [];
      setAllSoal(list);
      setFilterMapel((prev) => {
        if (!prev) return prev;
        const stillExists = list.some((s) => s.mata_pelajaran === prev);
        return stillExists ? prev : '';
      });
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const mapelCounts = useMemo(() => {
    const counts = {};
    for (const s of allSoal) {
      if (s.mata_pelajaran) {
        counts[s.mata_pelajaran] = (counts[s.mata_pelajaran] || 0) + 1;
      }
    }
    return counts;
  }, [allSoal]);

  const mapelOptions = useMemo(
    () => Object.keys(mapelCounts).sort((a, b) => a.localeCompare(b)),
    [mapelCounts]
  );

  const filteredSoal = useMemo(() => {
    return allSoal.filter((s) => {
      if (filterMapel && s.mata_pelajaran !== filterMapel) return false;
      if (filterTipe && s.tipe !== filterTipe) return false;
      return true;
    });
  }, [allSoal, filterMapel, filterTipe]);

  const totalPages = Math.max(1, Math.ceil(filteredSoal.length / ITEMS_PER_PAGE));
  const validPage = Math.min(currentPage, totalPages);
  const paginatedSoal = useMemo(() => {
    const start = (validPage - 1) * ITEMS_PER_PAGE;
    return filteredSoal.slice(start, start + ITEMS_PER_PAGE);
  }, [filteredSoal, validPage]);

  const triggerSwitchPopup = (nextMapel, nextTipe = filterTipe) => {
    const matchedCount = allSoal.filter((s) => {
      if (nextMapel && s.mata_pelajaran !== nextMapel) return false;
      if (nextTipe && s.tipe !== nextTipe) return false;
      return true;
    }).length;

    if (switchPopupTimerRef.current) {
      clearTimeout(switchPopupTimerRef.current);
    }

    const tipeLabel = nextTipe ? TIPE_SOAL.find((t) => t.value === nextTipe)?.label : '';
    setSwitchPopup({
      mapel: nextMapel || 'Semua Mata Pelajaran',
      tipeLabel,
      count: matchedCount,
      isAll: !nextMapel,
    });

    switchPopupTimerRef.current = setTimeout(() => {
      setSwitchPopup(null);
    }, 2400);
  };

  const handleFilterMapelChange = (newMapel) => {
    setFilterMapel(newMapel);
    setCurrentPage(1);
    triggerSwitchPopup(newMapel, filterTipe);
  };

  const handleFilterTipeChange = (newTipe) => {
    setFilterTipe(newTipe);
    setCurrentPage(1);
    triggerSwitchPopup(filterMapel, newTipe);
  };

  const resetForm = () => {
    setForm({
      mata_pelajaran: '',
      tipe: 'pg',
      pertanyaan: '',
      gambar: '',
      pilihan_a: '',
      pilihan_b: '',
      pilihan_c: '',
      pilihan_d: '',
      pilihan_e: '',
      kunci_jawaban: '',
      bobot: 1,
    });
    setEditingSoal(null);
  };

  const handleOpenCreate = () => {
    if (user?.username === 'guru' && allSoal.length >= 5) {
      setUpgradeMsg('Batas Akun Demo Tercapai! Anda hanya dapat menyimpan maksimal 5 butir soal di Bank Soal pada versi demo.');
      setShowUpgradeModal(true);
      return;
    }
    resetForm();
    setShowModal(true);
  };

  const handleOpenImport = () => {
    if (user?.username === 'guru' && allSoal.length >= 5) {
      setUpgradeMsg('Batas Akun Demo Tercapai! Anda hanya dapat menyimpan maksimal 5 butir soal di Bank Soal pada versi demo.');
      setShowUpgradeModal(true);
      return;
    }
    setExcelParsedSoal([]);
    setExcelFileName('');
    setExcelError(null);
    setShowImportModal(true);
  };

  const handleDownloadTemplate = () => {
    try {
      downloadSoalTemplateFile();
    } catch {
      window.location.href = '/api/soal/template';
    }
  };

  const handleDefaultMapelChange = (newMapel) => {
    setImportDefaultMapel(newMapel);
    if (excelParsedSoal.length > 0) {
      setExcelParsedSoal((prev) =>
        prev.map((item) => {
          const effectiveMapel = item.rawMapel || newMapel;
          const remainingErrors = item.errors.filter((e) => !e.includes('Mata pelajaran'));
          if (!effectiveMapel) {
            remainingErrors.push('Mata pelajaran belum terisi');
          }
          return {
            ...item,
            mata_pelajaran: effectiveMapel,
            isValid: remainingErrors.length === 0,
            errors: remainingErrors,
          };
        })
      );
    }
  };

  const handleExcelFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setExcelFileName(file.name);
    setExcelError(null);

    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const arrayBuffer = evt.target.result;
        const data = new Uint8Array(arrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });

        const targetSheetName =
          workbook.SheetNames.find((name) => name.toLowerCase().includes('soal')) ||
          workbook.SheetNames[0];

        // Extract & compress embedded pictures directly from the target worksheet in Excel ZIP archive
        const embeddedImages = await extractEmbeddedImagesFromExcel(arrayBuffer, targetSheetName);

        const worksheet = workbook.Sheets[targetSheetName];
        const rows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });

        if (!rows || rows.length === 0) {
          setExcelError('File Excel tidak memiliki baris data soal.');
          setExcelParsedSoal([]);
          return;
        }

        const parsed = [];
        rows.forEach((rawRow, idx) => {
          const row = {};
          Object.entries(rawRow).forEach(([k, v]) => {
            const cleanKey = k.toLowerCase().replace(/[^a-z0-9]/g, '');
            row[cleanKey] = typeof v === 'string' ? v.trim() : v;
          });

          const rawMapel = String(
            row['matapelajaran'] ||
            row['mapel'] ||
            row['subject'] ||
            ''
          ).trim();

          const mapel = rawMapel || importDefaultMapel || '';

          const tipeRaw = String(row['tipesoal'] || row['tipe'] || row['jenis'] || 'pg').toLowerCase().trim();
          let tipe = 'pg';
          if (tipeRaw.includes('pg') || tipeRaw.includes('ganda') || tipeRaw.includes('pilihan')) {
            tipe = 'pg';
          } else if (tipeRaw.includes('benar') || tipeRaw.includes('b/s') || tipeRaw.includes('bs') || tipeRaw.includes('false')) {
            tipe = 'benar_salah';
          } else if (tipeRaw.includes('singkat') || tipeRaw.includes('isian')) {
            tipe = 'isian';
          } else if (tipeRaw.includes('uraian') || tipeRaw.includes('esai') || tipeRaw.includes('essay')) {
            tipe = 'uraian';
          }

          const pertanyaan = String(row['pertanyaan'] || row['soal'] || row['butirsoal'] || row['question'] || '').trim();

          // 1. Check if an embedded image is anchored to this row in the Excel file
          const excelXmlRow = typeof rawRow.__rowNum__ === 'number' ? rawRow.__rowNum__ : (idx + 1);
          let gambar = embeddedImages[excelXmlRow] || '';

          // 2. Check text column if no drawing anchor was found
          const rawGambar = String(
            row['gambarsoalopsional'] ||
            row['gambarsoal'] ||
            row['gambar'] ||
            row['fotosoal'] ||
            row['image'] ||
            row['linkurlgambaropsional'] ||
            row['linkurlgambar'] ||
            row['linkgambar'] ||
            row['urlgambar'] ||
            row['imageurl'] ||
            ''
          ).trim();

          if (!gambar && rawGambar && !rawGambar.startsWith('[') && !rawGambar.toLowerCase().includes('sisipkan') && !rawGambar.startsWith('#')) {
            gambar = rawGambar;
          }

          // 3. Fallback ONLY when workbook has no row anchors at all (never misalign anchored images!)
          if (!gambar && !embeddedImages._hasRowMappings && embeddedImages._allMedia && embeddedImages._allMedia.length > 0) {
            if (embeddedImages._allMedia.length === 1 && idx === 0) {
              gambar = embeddedImages._allMedia[0].dataUrl;
            } else if (rawGambar.startsWith('[') && embeddedImages._allMedia[idx]) {
              gambar = embeddedImages._allMedia[idx].dataUrl;
            }
          }

          const pilA = String(row['pilihana'] || row['opsia'] || row['a'] || '').trim();
          const pilB = String(row['pilihanb'] || row['opsib'] || row['b'] || '').trim();
          const pilC = String(row['pilihanc'] || row['opsic'] || row['c'] || '').trim();
          const pilD = String(row['pilihand'] || row['opsid'] || row['d'] || '').trim();
          const pilE = String(row['pilihane'] || row['opsie'] || row['e'] || '').trim();

          let kunciRaw = String(row['kuncijawaban'] || row['kunci'] || row['jawaban'] || row['key'] || '').trim();
          let kunci = kunciRaw;
          if (tipe === 'pg') {
            kunci = kunciRaw ? kunciRaw.charAt(0).toLowerCase() : '';
          } else if (tipe === 'benar_salah') {
            const kl = kunciRaw.toLowerCase();
            if (kl.includes('benar') || kl === 'b' || kl === 'true' || kl === 't' || kl === '1') {
              kunci = 'benar';
            } else if (kl.includes('salah') || kl === 's' || kl === 'false' || kl === 'f' || kl === '0') {
              kunci = 'salah';
            }
          }

          const bobotRaw = parseInt(row['bobot'] || row['poin'] || row['skor'] || 1);
          const bobot = !isNaN(bobotRaw) && bobotRaw > 0 ? bobotRaw : 1;

          // If row is completely empty, skip it
          if (!pertanyaan && !pilA && !pilB && !kunciRaw && !rawMapel && !gambar) {
            return;
          }

          // Validation
          const errors = [];
          if (!pertanyaan) errors.push('Teks pertanyaan kosong');
          if (!mapel) errors.push('Mata pelajaran belum terisi');
          if (tipe === 'pg') {
            if (!pilA || !pilB) errors.push('Pilihan A & B wajib diisi untuk PG');
            if (!kunci || !['a', 'b', 'c', 'd', 'e'].includes(kunci)) {
              errors.push('Kunci jawaban PG harus A, B, C, D, atau E');
            }
          } else if (tipe === 'benar_salah') {
            if (!kunci || !['benar', 'salah'].includes(kunci)) {
              errors.push('Kunci jawaban Benar/Salah harus "Benar" atau "Salah"');
            }
          }

          parsed.push({
            rowNum: idx + 2,
            rawMapel,
            mata_pelajaran: mapel,
            tipe,
            pertanyaan,
            gambar,
            pilihan_a: pilA,
            pilihan_b: pilB,
            pilihan_c: pilC,
            pilihan_d: pilD,
            pilihan_e: pilE,
            kunci_jawaban: kunci,
            bobot,
            isValid: errors.length === 0,
            errors,
          });
        });

        if (parsed.length === 0) {
          setExcelError('Tidak ditemukan baris data soal yang terbaca pada file ini.');
          setExcelParsedSoal([]);
        } else {
          setExcelParsedSoal(parsed);
        }
      } catch (err) {
        console.error('Error reading excel file:', err);
        setExcelError('Gagal membaca file Excel. Pastikan berkas berformat .xlsx, .xls, atau .csv yang valid.');
        setExcelParsedSoal([]);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleImportSubmit = async (e) => {
    if (e) e.preventDefault();
    const validSoal = excelParsedSoal.filter((s) => s.isValid);
    if (validSoal.length === 0) {
      setExcelError('Tidak ada butir soal valid yang siap diimpor. Silakan periksa kembali file Anda.');
      return;
    }

    if (user?.username === 'guru' && allSoal.length + validSoal.length > 5) {
      setUpgradeMsg(`Batas Akun Demo Tercapai! Bank Soal versi demo dibatasi maksimal 5 butir soal (saat ini tersimpan ${allSoal.length} soal, sisa kuota: ${Math.max(0, 5 - allSoal.length)} butir).`);
      setShowUpgradeModal(true);
      setShowImportModal(false);
      return;
    }

    setImportProcessing(true);
    setExcelError(null);

    const payloadItems = validSoal.map((s) => ({
      mata_pelajaran: s.mata_pelajaran || importDefaultMapel,
      tipe: s.tipe,
      pertanyaan: s.pertanyaan,
      gambar: s.gambar || null,
      pilihan_a: s.pilihan_a,
      pilihan_b: s.pilihan_b,
      pilihan_c: s.pilihan_c,
      pilihan_d: s.pilihan_d,
      pilihan_e: s.pilihan_e,
      kunci_jawaban: s.kunci_jawaban,
      bobot: s.bobot,
    }));

    // Split into lightweight chunks (max 5 questions or ~450 KB per request) to prevent HTTP 413 & D1 timeouts
    const MAX_CHUNK_ITEMS = 5;
    const MAX_CHUNK_BYTES = 450 * 1024;
    const chunks = [];
    let currentChunk = [];
    let currentBytes = 0;

    for (const item of payloadItems) {
      const itemBytes = JSON.stringify(item).length;
      if (
        currentChunk.length > 0 &&
        (currentChunk.length >= MAX_CHUNK_ITEMS || currentBytes + itemBytes > MAX_CHUNK_BYTES)
      ) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentBytes = 0;
      }
      currentChunk.push(item);
      currentBytes += itemBytes;
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    let totalCreated = 0;
    let totalSkipped = 0;
    const collectedErrors = [];

    try {
      setImportProgress({ current: 0, total: payloadItems.length });

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const chunk = chunks[cIdx];
        const res = await authFetch('/api/soal', {
          method: 'POST',
          body: JSON.stringify({
            soal: chunk,
            default_mapel: importDefaultMapel,
          }),
        });

        const rawText = await res.text();
        let data = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = {
            error:
              res.status === 413
                ? 'Ukuran file/gambar terlalu besar untuk diproses server.'
                : res.status === 504
                ? 'Server kehabisan waktu saat menyimpan ke database.'
                : `Respons server tidak valid (HTTP ${res.status}).`,
          };
        }

        if (!res.ok) {
          if (data.upgrade_required || data.error === 'LIMIT_DEMO_REACHED') {
            setUpgradeMsg(data.message || 'Batas Akun Demo Tercapai! Anda hanya dapat menyimpan maksimal 5 butir soal di Bank Soal pada versi demo.');
            setShowUpgradeModal(true);
            setShowImportModal(false);
            if (totalCreated > 0) loadSoal();
            return;
          }
          const errMsg = data.error || `Gagal mengimpor pada batch ${cIdx + 1}`;
          if (totalCreated > 0) {
            setAlert({
              type: 'warning',
              message: `Sebagian berhasil (${totalCreated} soal tersimpan), namun berhenti di batch ${cIdx + 1}: ${errMsg}`,
            });
            loadSoal();
          } else {
            setExcelError(errMsg);
          }
          return;
        }

        totalCreated += data.created_count || 0;
        totalSkipped += data.skipped_count || 0;
        if (Array.isArray(data.errors)) {
          collectedErrors.push(...data.errors);
        }

        setImportProgress({
          current: Math.min(payloadItems.length, totalCreated + totalSkipped),
          total: payloadItems.length,
        });
      }

      setAlert({
        type: 'success',
        message: `Berhasil mengimpor ${totalCreated} butir soal ke Bank Soal.${totalSkipped > 0 ? ` (${totalSkipped} soal dilewati karena data tidak lengkap)` : ''}`,
      });
      setShowImportModal(false);
      setExcelParsedSoal([]);
      setExcelFileName('');
      setExcelError(null);
      loadSoal();
    } catch (err) {
      console.error(err);
      const errDetail = err?.message ? ` (${err.message})` : '';
      if (totalCreated > 0) {
        setAlert({
          type: 'warning',
          message: `Berhasil menyimpan ${totalCreated} soal, lalu koneksi terputus${errDetail}. Periksa Bank Soal sebelum mengulang sisanya.`,
        });
        loadSoal();
      } else {
        setExcelError(`Terjadi kesalahan koneksi saat mengimpor butir soal${errDetail}.`);
      }
    } finally {
      setImportProcessing(false);
      setImportProgress(null);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    try {
      const method = editingSoal ? 'PUT' : 'POST';
      const body = editingSoal ? { ...form, id: editingSoal.id } : form;

      const res = await authFetch('/api/soal', {
        method,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const data = await res.json();
        if (data.upgrade_required || data.error === 'LIMIT_DEMO_REACHED') {
          setUpgradeMsg(data.message || 'Batas Akun Demo Tercapai! Anda hanya dapat menyimpan maksimal 5 butir soal di Bank Soal pada versi demo.');
          setShowUpgradeModal(true);
          setShowModal(false);
          return;
        }
        setAlert({ type: 'danger', message: data.error });
        return;
      }

      setAlert({ type: 'success', message: editingSoal ? 'Soal berhasil diupdate' : 'Soal berhasil ditambahkan' });
      setShowModal(false);
      resetForm();
      loadSoal();
    } catch (err) {
      setAlert({ type: 'danger', message: 'Gagal menyimpan soal' });
    }
  };

  const handleEdit = (soal) => {
    setForm({
      mata_pelajaran: soal.mata_pelajaran,
      tipe: soal.tipe,
      pertanyaan: soal.pertanyaan,
      gambar: soal.gambar || '',
      pilihan_a: soal.pilihan_a || '',
      pilihan_b: soal.pilihan_b || '',
      pilihan_c: soal.pilihan_c || '',
      pilihan_d: soal.pilihan_d || '',
      pilihan_e: soal.pilihan_e || '',
      kunci_jawaban: soal.kunci_jawaban || '',
      bobot: soal.bobot || 1,
    });
    setEditingSoal(soal);
    setShowModal(true);
  };

  const handleDelete = async (id) => {
    const ok = await showConfirm({
      title: 'Hapus Butir Soal',
      message: 'Apakah Anda yakin ingin menghapus butir soal ini? Tindakan ini tidak dapat dibatalkan.',
      confirmText: 'Ya, Hapus Soal',
      type: 'danger',
    });
    if (!ok) return;

    try {
      await authFetch(`/api/soal?id=${id}`, { method: 'DELETE' });
      setAlert({ type: 'success', message: 'Soal berhasil dihapus' });
      loadSoal();
    } catch {
      setAlert({ type: 'danger', message: 'Gagal menghapus soal' });
    }
  };

  const handleDeleteByMapel = async (targetMapel) => {
    if (!targetMapel) return;
    const count = mapelCounts[targetMapel] || 0;
    const ok = await showConfirm({
      title: `Hapus Semua Soal "${targetMapel}"`,
      message: `Apakah Anda yakin ingin menghapus sekaligus ${count} butir soal pada mata pelajaran "${targetMapel}"? Soal yang sudah pernah dijawab siswa pada ujian tidak akan dihapus.`,
      confirmText: `Ya, Hapus ${count} Soal`,
      type: 'danger',
    });
    if (!ok) return;

    setDeletingMapel(true);
    try {
      const res = await authFetch(`/api/soal?mapel=${encodeURIComponent(targetMapel)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) {
        setAlert({ type: 'danger', message: data.error || 'Gagal menghapus soal per mata pelajaran' });
        return;
      }

      setAlert({
        type: data.protected_count > 0 ? 'warning' : 'success',
        message: data.message || `Berhasil menghapus soal pada mata pelajaran "${targetMapel}"`,
      });
      setShowDeleteMapelModal(false);
      setDeleteTargetMapel('');
      if (filterMapel === targetMapel && !data.protected_count) {
        setFilterMapel('');
      }
      setCurrentPage(1);
      await loadSoal();
    } catch {
      setAlert({ type: 'danger', message: 'Terjadi kesalahan saat menghapus soal per mata pelajaran' });
    } finally {
      setDeletingMapel(false);
    }
  };

  const getMapelList = () => mapelOptions;

  if (authLoading) {
    return <div className="loading-page"><div className="spinner" /><p>Memuat...</p></div>;
  }

  return (
    <div className="app-container">
      <Navbar user={user} onLogout={logout} role="guru" />

      <main className="main-content">
        <div className="page-header-ribbon">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
              <h1 style={{ fontSize: 24, fontWeight: 700, color: '#191919', margin: 0 }}>Bank Soal</h1>
              {user?.role === 'superadmin' && (
                <span className="badge" style={{ background: '#0f172a', color: '#ffffff', fontSize: 11, padding: '3px 10px', fontWeight: 700 }}>
                  Mode Superadmin — Seluruh Guru
                </span>
              )}
            </div>
            <p style={{ fontSize: 13, color: '#666666', marginTop: 4, margin: '4px 0 0' }}>
              {user?.role === 'superadmin' 
                ? 'Memantau seluruh butir soal yang dibuat oleh semua dewan guru' 
                : 'Kelola koleksi butir soal untuk asesmen dan lembar ujian siswa'}
            </p>
          </div>
          <div className="page-header-actions" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleOpenImport}
              style={{
                borderRadius: 8,
                padding: '8px 16px',
                fontSize: 13,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                background: '#ffffff',
                border: '1px solid #cbd5e1',
                color: '#0f172a',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              Import Excel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleOpenCreate}
              style={{ borderRadius: 8, padding: '8px 18px', fontSize: 13, fontWeight: 600, background: '#0a66c2', display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              Tambah Soal Baru
            </button>
          </div>
        </div>

        {alert && (
          <div className={`alert alert-${alert.type}`}>
            {alert.message}
            <button className="btn btn-ghost btn-sm" onClick={() => setAlert(null)} style={{ marginLeft: 'auto' }}>✕</button>
          </div>
        )}

        {/* Filters */}
        <div className="card" style={{ marginBottom: 'var(--space-lg)' }}>
          <div style={{ display: 'flex', gap: 'var(--space-md)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="form-group" style={{ margin: 0, flex: '1 1 200px' }}>
              <label className="form-label">Mata Pelajaran</label>
              <select
                className="form-select"
                value={filterMapel}
                onChange={(e) => handleFilterMapelChange(e.target.value)}
              >
                <option value="">Semua ({allSoal.length})</option>
                {getMapelList().map((m) => (
                  <option key={m} value={m}>
                    {m} ({mapelCounts[m] || 0})
                  </option>
                ))}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0, flex: '1 1 200px' }}>
              <label className="form-label">Tipe Soal</label>
              <select
                className="form-select"
                value={filterTipe}
                onChange={(e) => handleFilterTipeChange(e.target.value)}
              >
                <option value="">Semua</option>
                {TIPE_SOAL.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setCurrentPage(1);
                triggerSwitchPopup(filterMapel, filterTipe);
              }}
              style={{ height: 42 }}
            >
              Filter
            </button>
          </div>
        </div>

        {/* Soal List */}
        <div className="card">
          <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 className="card-title" style={{ margin: 0 }}>
                Daftar Soal ({filteredSoal.length})
              </h2>
              {filteredSoal.length > ITEMS_PER_PAGE && (
                <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                  Menampilkan {(validPage - 1) * ITEMS_PER_PAGE + 1}–{Math.min(validPage * ITEMS_PER_PAGE, filteredSoal.length)} dari {filteredSoal.length} soal
                </div>
              )}
            </div>

            {mapelOptions.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {filterMapel ? (
                  (mapelCounts[filterMapel] || 0) > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={deletingMapel}
                      onClick={() => handleDeleteByMapel(filterMapel)}
                      style={{
                        background: '#fef2f2',
                        color: '#b91c1c',
                        border: '1px solid #fecaca',
                        fontWeight: 600,
                        fontSize: 12,
                        padding: '6px 12px',
                        borderRadius: 8,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                      <span>Hapus Semua &quot;{filterMapel}&quot; ({mapelCounts[filterMapel]})</span>
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={deletingMapel}
                    onClick={() => {
                      setDeleteTargetMapel(mapelOptions[0] || '');
                      setShowDeleteMapelModal(true);
                    }}
                    style={{
                      background: '#ffffff',
                      color: '#dc2626',
                      border: '1px solid #fca5a5',
                      fontWeight: 600,
                      fontSize: 12,
                      padding: '6px 12px',
                      borderRadius: 8,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                    <span>Hapus per Mapel</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {loading ? (
            <div className="loading-page" style={{ minHeight: 200 }}><div className="spinner" /></div>
          ) : filteredSoal.length === 0 ? (
            <div className="empty-state" style={{ padding: '48px 24px', textAlign: 'center' }}>
              <div
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: 14,
                  background: '#f1f5f9',
                  color: '#64748b',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  margin: '0 auto 16px',
                }}
              >
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 28, height: 28, marginBottom: 0, opacity: 1 }}>
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="16" y1="13" x2="8" y2="13" />
                  <line x1="16" y1="17" x2="8" y2="17" />
                  <polyline points="10 9 9 9 8 9" />
                </svg>
              </div>
              <h3 style={{ fontSize: 17, fontWeight: 700, color: '#0f172a', margin: '0 0 6px' }}>Belum ada butir soal</h3>
              <p style={{ fontSize: 13, color: '#64748b', maxWidth: 420, margin: '0 auto 20px', lineHeight: 1.5 }}>
                Mulai susun butir soal secara manual atau gunakan fitur import masal langsung dari file Excel.
              </p>
              <div style={{ display: 'flex', gap: 12, justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleOpenImport}
                  style={{
                    height: 42,
                    padding: '0 18px',
                    borderRadius: 8,
                    fontSize: 13,
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    color: '#0f172a',
                    boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 16, height: 16, margin: 0, opacity: 1 }}>
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                  Import dari Excel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleOpenCreate}
                  style={{
                    height: 42,
                    padding: '0 18px',
                    borderRadius: 8,
                    fontSize: 13,
                    fontWeight: 600,
                    background: '#0a66c2',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    boxShadow: '0 1px 2px rgba(10,102,194,0.2)',
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ width: 16, height: 16, margin: 0, opacity: 1 }}>
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  Tambah Soal Baru
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-md)' }}>
              {paginatedSoal.map((soal, idx) => {
                const displayIdx = (validPage - 1) * ITEMS_PER_PAGE + idx + 1;
                return (
                <div key={soal.id} className="card" style={{ padding: 'var(--space-lg)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 'var(--space-md)' }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', gap: 'var(--space-sm)', marginBottom: 'var(--space-sm)', flexWrap: 'wrap', alignItems: 'center' }}>
                        <span className="badge badge-primary">{soal.mata_pelajaran}</span>
                        <span className="badge badge-gray">
                          {TIPE_SOAL.find(t => t.value === soal.tipe)?.label || soal.tipe}
                        </span>
                        <span className="badge badge-info">Bobot: {soal.bobot}</span>
                        {soal.gambar && (
                          <span
                            className="badge"
                            style={{
                              background: '#ecfdf5',
                              color: '#047857',
                              border: '1px solid #a7f3d0',
                              fontWeight: 700,
                              fontSize: 11,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              cursor: 'pointer',
                            }}
                            onClick={() => setLightboxImage(soal.gambar)}
                            title="Klik untuk melihat gambar soal"
                          >
                            🖼️ Bergambar
                          </span>
                        )}
                        {(soal.nama_guru || user?.role === 'superadmin') && (
                          <span
                            className="badge"
                            style={{
                              background: '#ede9fe',
                              color: '#6d28d9',
                              border: '1px solid #ddd6fe',
                              fontWeight: 700,
                              fontSize: 11,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ width: 12, height: 12, margin: 0, opacity: 1 }}>
                              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                              <circle cx="12" cy="7" r="4" />
                            </svg>
                            Guru: {soal.nama_guru || soal.username_guru || 'Dewan Guru'}
                          </span>
                        )}
                      </div>
                      <p style={{ fontSize: 'var(--font-size-md)', color: 'var(--gray-800)', lineHeight: 1.6 }}>
                        <strong>#{displayIdx}</strong> — {soal.pertanyaan}
                      </p>
                      {soal.gambar && (
                        <div style={{ margin: '8px 0 12px' }}>
                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 12,
                              background: '#f8fafc',
                              border: '1px solid #cbd5e1',
                              borderRadius: 8,
                              padding: '6px 12px 6px 6px',
                              cursor: 'zoom-in',
                              transition: 'all 0.15s ease',
                            }}
                            onClick={() => setLightboxImage(soal.gambar)}
                            title="Klik untuk memperbesar gambar (HD)"
                          >
                            <img
                              src={soal.gambar}
                              alt="Gambar Soal"
                              loading="lazy"
                              decoding="async"
                              style={{
                                width: 90,
                                height: 62,
                                objectFit: 'contain',
                                borderRadius: 6,
                                background: '#ffffff',
                                border: '1px solid #e2e8f0',
                              }}
                            />
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a' }}>
                                Gambar Terlampir
                              </div>
                              <div style={{ fontSize: 11, color: '#64748b', display: 'flex', alignItems: 'center', gap: 4 }}>
                                🔍 Klik untuk perbesar (HD)
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                      {soal.tipe === 'pg' && (
                        <div style={{ marginTop: 'var(--space-sm)', fontSize: 'var(--font-size-sm)', color: 'var(--gray-600)' }}>
                          {['a', 'b', 'c', 'd', 'e'].map(opt => soal[`pilihan_${opt}`] && (
                            <div key={opt} style={{ 
                              padding: '2px 0',
                              fontWeight: soal.kunci_jawaban?.toLowerCase() === opt ? 700 : 400,
                              color: soal.kunci_jawaban?.toLowerCase() === opt ? 'var(--success)' : 'inherit'
                            }}>
                              {opt.toUpperCase()}. {soal[`pilihan_${opt}`]}
                              {soal.kunci_jawaban?.toLowerCase() === opt && ' ✓'}
                            </div>
                          ))}
                        </div>
                      )}
                      {soal.tipe !== 'pg' && soal.kunci_jawaban && (
                        <div style={{ marginTop: 'var(--space-sm)', fontSize: 'var(--font-size-sm)', color: 'var(--success)' }}>
                          Kunci: {soal.kunci_jawaban}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 'var(--space-xs)' }}>
                      <button className="btn btn-ghost btn-sm" onClick={() => handleEdit(soal)} title="Edit Soal">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                      </button>
                      <button className="btn btn-ghost btn-sm" onClick={() => handleDelete(soal.id)} style={{ color: 'var(--danger)' }} title="Hapus Soal">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        </svg>
                      </button>
                    </div>
                  </div>
                </div>
                );
              })}

              {totalPages > 1 && (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 10,
                    paddingTop: 12,
                    borderTop: '1px solid #e2e8f0',
                  }}
                >
                  <span style={{ fontSize: 12, color: '#64748b', fontWeight: 500 }}>
                    Halaman <strong>{validPage}</strong> dari <strong>{totalPages}</strong> ({filteredSoal.length} soal)
                  </span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={validPage <= 1}
                      onClick={() => {
                        setCurrentPage((p) => Math.max(1, p - 1));
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      ← Sebelumnya
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={validPage >= totalPages}
                      onClick={() => {
                        setCurrentPage((p) => Math.min(totalPages, p + 1));
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      Berikutnya →
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Add/Edit Modal */}
      {showModal && (
        <div className="modal-overlay" onClick={(e) => e.target === e.currentTarget && setShowModal(false)}>
          <div className="modal modal-lg">
            <div className="modal-header">
              <h2 className="modal-title">{editingSoal ? 'Edit Soal' : 'Tambah Soal Baru'}</h2>
              <button className="modal-close" onClick={() => setShowModal(false)}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            <form onSubmit={handleSubmit}>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">Mata Pelajaran *</label>
                  <input
                    className="form-input"
                    value={form.mata_pelajaran}
                    onChange={(e) => setForm({ ...form, mata_pelajaran: e.target.value })}
                    placeholder="cth: Matematika"
                    required
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">Tipe Soal *</label>
                  <select
                    className="form-select"
                    value={form.tipe}
                    onChange={(e) => setForm({ ...form, tipe: e.target.value })}
                  >
                    {TIPE_SOAL.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Pertanyaan *</label>
                <textarea
                  className="form-textarea"
                  value={form.pertanyaan}
                  onChange={(e) => setForm({ ...form, pertanyaan: e.target.value })}
                  placeholder="Tulis pertanyaan di sini..."
                  required
                />
              </div>

              {/* Lampiran Gambar Soal (Opsional) */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: 14,
                  marginBottom: 16,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <label className="form-label" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, color: '#0f172a' }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" />
                      <polyline points="21 15 16 10 5 21" />
                    </svg>
                    Gambar Pendukung Soal <span style={{ fontSize: 11, fontWeight: 500, color: '#64748b' }}>(Opsional)</span>
                  </label>
                  {form.gambar && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setForm({ ...form, gambar: '' })}
                      style={{ color: '#ef4444', fontSize: 11, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                      Hapus Gambar
                    </button>
                  )}
                </div>

                {form.gambar ? (
                  <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                    <div
                      style={{
                        position: 'relative',
                        borderRadius: 8,
                        overflow: 'hidden',
                        border: '1px solid #cbd5e1',
                        background: '#ffffff',
                        padding: 4,
                      }}
                    >
                      <img
                        src={form.gambar}
                        alt="Pratinjau Soal"
                        style={{
                          maxHeight: 180,
                          maxWidth: '100%',
                          display: 'block',
                          borderRadius: 6,
                          objectFit: 'contain',
                          cursor: 'zoom-in',
                        }}
                        onClick={() => setLightboxImage(form.gambar)}
                        title="Klik untuk memperbesar gambar"
                      />
                    </div>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: '#16a34a', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                        ✓ Gambar terpasang pada butir soal ini
                      </div>
                      <p style={{ fontSize: 11, color: '#64748b', margin: '0 0 8px', lineHeight: 1.4 }}>
                        Gambar akan otomatis tampil di bawah pertanyaan saat siswa mengerjakan ujian.
                      </p>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setLightboxImage(form.gambar)}
                        style={{ fontSize: 11, height: 30 }}
                      >
                        🔍 Lihat Ukuran Penuh (HD)
                      </button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                      <label
                        className="btn btn-secondary btn-sm"
                        style={{
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          height: 34,
                          borderRadius: 6,
                          background: '#ffffff',
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="17 8 12 3 7 8" />
                          <line x1="12" y1="3" x2="12" y2="15" />
                        </svg>
                        Pilih Gambar dari Perangkat
                        <input
                          type="file"
                          accept="image/*"
                          style={{ display: 'none' }}
                          onChange={handleImageUpload}
                        />
                      </label>
                      <span style={{ fontSize: 11, color: '#94a3b8', display: 'flex', alignItems: 'center' }}>
                        atau tempel URL gambar web di bawah:
                      </span>
                    </div>
                    <input
                      className="form-input"
                      type="url"
                      placeholder="https://... (URL gambar langsung)"
                      value={form.gambar}
                      onChange={(e) => setForm({ ...form, gambar: e.target.value })}
                      style={{ fontSize: 12, height: 36, background: '#ffffff' }}
                    />
                    <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>
                      Mendukung format PNG, JPG, JPEG, WEBP, SVG, GIF (Maks. 5 MB).
                    </div>
                  </div>
                )}
              </div>

              {form.tipe === 'pg' && (
                <>
                  {['a', 'b', 'c', 'd', 'e'].map(opt => (
                    <div className="form-group" key={opt}>
                      <label className="form-label">Pilihan {opt.toUpperCase()} {opt <= 'b' ? '*' : ''}</label>
                      <input
                        className="form-input"
                        value={form[`pilihan_${opt}`]}
                        onChange={(e) => setForm({ ...form, [`pilihan_${opt}`]: e.target.value })}
                        placeholder={`Pilihan ${opt.toUpperCase()}`}
                        required={opt <= 'b'}
                      />
                    </div>
                  ))}
                  <div className="form-group">
                    <label className="form-label">Kunci Jawaban (A/B/C/D/E) *</label>
                    <select
                      className="form-select"
                      value={form.kunci_jawaban}
                      onChange={(e) => setForm({ ...form, kunci_jawaban: e.target.value })}
                      required
                    >
                      <option value="">Pilih kunci...</option>
                      {['a', 'b', 'c', 'd', 'e'].map(opt => (
                        <option key={opt} value={opt}>{opt.toUpperCase()}</option>
                      ))}
                    </select>
                  </div>
                </>
              )}

              {form.tipe === 'benar_salah' && (
                <div className="form-group">
                  <label className="form-label">Kunci Jawaban *</label>
                  <select
                    className="form-select"
                    value={form.kunci_jawaban}
                    onChange={(e) => setForm({ ...form, kunci_jawaban: e.target.value })}
                    required
                  >
                    <option value="">Pilih...</option>
                    <option value="benar">Benar</option>
                    <option value="salah">Salah</option>
                  </select>
                </div>
              )}

              {form.tipe === 'isian' && (
                <div className="form-group">
                  <label className="form-label">Kunci Jawaban *</label>
                  <input
                    className="form-input"
                    value={form.kunci_jawaban}
                    onChange={(e) => setForm({ ...form, kunci_jawaban: e.target.value })}
                    placeholder="Jawaban yang benar"
                    required
                  />
                </div>
              )}

              {form.tipe === 'uraian' && (
                <div className="form-group">
                  <label className="form-label">Panduan Jawaban (opsional)</label>
                  <textarea
                    className="form-textarea"
                    value={form.kunci_jawaban}
                    onChange={(e) => setForm({ ...form, kunci_jawaban: e.target.value })}
                    placeholder="Panduan jawaban untuk koreksi manual..."
                  />
                </div>
              )}

              <div className="form-group">
                <label className="form-label">Bobot Nilai</label>
                <input
                  type="number"
                  className="form-input"
                  value={form.bobot}
                  onChange={(e) => setForm({ ...form, bobot: parseInt(e.target.value) || 1 })}
                  min="1"
                  max="10"
                />
              </div>

              <div style={{ display: 'flex', gap: 'var(--space-md)', justifyContent: 'flex-end', marginTop: 'var(--space-lg)' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setShowModal(false)}>Batal</button>
                <button type="submit" className="btn btn-primary">
                  {editingSoal ? 'Update Soal' : 'Simpan Soal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Import Soal Masal dari Excel */}
      {showImportModal && (
        <div className="modal-overlay" onClick={(e) => e.target === e.currentTarget && setShowImportModal(false)}>
          <div
            className="modal"
            style={{
              maxWidth: 880,
              width: '95%',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              padding: 0,
              overflow: 'hidden',
              borderRadius: 12,
            }}
          >
            {/* Header Modal */}
            <div
              className="modal-header"
              style={{
                padding: '16px 20px',
                borderBottom: '1px solid #e2e8f0',
                background: '#ffffff',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <h2 className="modal-title" style={{ fontSize: 18, fontWeight: 700, color: '#0f172a', margin: 0 }}>
                  Import Soal Masal dari Excel
                </h2>
                <p style={{ fontSize: 12, color: '#64748b', margin: '3px 0 0' }}>
                  Unggah banyak butir soal sekaligus melalui format spreadsheet .xlsx atau .xls standar
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setShowImportModal(false)}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: '#64748b',
                  padding: 6,
                  borderRadius: 6,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            {/* Konten Modal */}
            <div style={{ padding: '20px', overflowY: 'auto', flex: 1, background: '#f8fafc' }}>
              {/* Langkah 1: Unduh Format Template */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: '14px 18px',
                  marginBottom: 16,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <div style={{ maxWidth: 520 }}>
                  <h4 style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#0f172a' }}>
                    Langkah 1: Unduh Format Template Resmi
                  </h4>
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: '#64748b', lineHeight: 1.5 }}>
                    File spreadsheet resmi sudah mencakup kolom terstandar, petunjuk pengisian, dan dukungan <strong>upload gambar soal langsung di Excel</strong> (Pilihan Ganda, Benar/Salah, Isian, Uraian).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleDownloadTemplate}
                  className="btn btn-secondary btn-sm"
                  style={{
                    background: '#0f172a',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: 6,
                    padding: '8px 16px',
                    fontWeight: 600,
                    fontSize: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 7,
                    cursor: 'pointer',
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                  Unduh Template Excel (.xlsx)
                </button>
              </div>

              {/* Langkah 2: Mata Pelajaran Default (Opsional) */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: '14px 18px',
                  marginBottom: 16,
                }}
              >
                <label className="form-label" style={{ fontWeight: 600, fontSize: 13, color: '#0f172a', marginBottom: 2 }}>
                  Langkah 2: Mata Pelajaran Default (Opsional)
                </label>
                <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 8px', lineHeight: 1.4 }}>
                  Nilai ini akan otomatis diterapkan bila ada baris butir soal di file Excel yang kolom Mata Pelajarannya dikosongkan.
                </p>
                <input
                  className="form-input"
                  placeholder="cth: Informatika / Koding dan Kecerdasan Artifisial"
                  value={importDefaultMapel}
                  onChange={(e) => handleDefaultMapelChange(e.target.value)}
                  style={{ fontSize: 13, borderRadius: 6, maxWidth: 440 }}
                />
              </div>

              {/* Langkah 3: Upload File Excel */}
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: '14px 18px',
                  marginBottom: 16,
                }}
              >
                <label className="form-label" style={{ fontWeight: 600, fontSize: 13, color: '#0f172a', marginBottom: 8 }}>
                  Langkah 3: Unggah File Excel Yang Telah Diisi
                </label>
                <div
                  style={{
                    border: '2px dashed #cbd5e1',
                    borderRadius: 8,
                    padding: '24px 16px',
                    textAlign: 'center',
                    background: '#f8fafc',
                    cursor: 'pointer',
                    position: 'relative',
                    transition: 'border-color 150ms ease',
                  }}
                >
                  <input
                    type="file"
                    accept=".xlsx, .xls, .csv"
                    onChange={handleExcelFileChange}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 0,
                      cursor: 'pointer',
                    }}
                  />
                  <div
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 8,
                      background: '#0f172a',
                      color: '#ffffff',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      margin: '0 auto 10px',
                    }}
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                      <line x1="12" y1="18" x2="12" y2="12" />
                      <polyline points="9 15 12 12 15 15" />
                    </svg>
                  </div>
                  <p style={{ margin: 0, fontWeight: 700, fontSize: 13, color: '#0f172a' }}>
                    {excelFileName ? `Berkas Terpilih: ${excelFileName}` : 'Klik atau Tarik File Excel ke Sini (.xlsx, .xls)'}
                  </p>
                  <p style={{ margin: '4px 0 0', fontSize: 11, color: '#64748b' }}>
                    Sistem akan membaca sheet &apos;Template Soal&apos; atau lembar kerja pertama yang terisi data.
                  </p>
                  <p style={{ margin: '6px 0 0', fontSize: 11, color: '#0369a1', fontWeight: 600 }}>
                    💡 Tips Soal Bergambar: Anda bisa langsung menyisipkan foto/gambar ke dalam baris/sel Excel (menu Insert &gt; Pictures di Excel). Sistem otomatis mengekstrak gambar tanpa perlu link URL luar.
                  </p>
                </div>
              </div>

              {/* Notifikasi Error */}
              {excelError && (
                <div
                  style={{
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    borderRadius: 6,
                    padding: '10px 14px',
                    color: '#991b1b',
                    fontSize: 12,
                    marginBottom: 16,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                  <span>{excelError}</span>
                </div>
              )}

              {/* Langkah 4: Tabel Pratinjau & Validasi */}
              {excelParsedSoal.length > 0 && (
                <div
                  style={{
                    background: '#ffffff',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                    padding: '14px 18px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 10,
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <div>
                      <h4 style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#0f172a' }}>
                        Pratinjau Butir Soal ({excelParsedSoal.length} Baris Terdeteksi)
                      </h4>
                      <p style={{ margin: '2px 0 0', fontSize: 11, color: '#64748b' }}>
                        Periksa kembali butir soal sebelum dikonfirmasi masuk ke Bank Soal.
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          padding: '3px 8px',
                          borderRadius: 4,
                          background: '#f0fdf4',
                          color: '#166534',
                          border: '1px solid #bbf7d0',
                        }}
                      >
                        Valid: {excelParsedSoal.filter((s) => s.isValid).length}
                      </span>
                      {excelParsedSoal.filter((s) => !s.isValid).length > 0 && (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '3px 8px',
                            borderRadius: 4,
                            background: '#fef2f2',
                            color: '#991b1b',
                            border: '1px solid #fecaca',
                          }}
                        >
                          Perlu Diperiksa: {excelParsedSoal.filter((s) => !s.isValid).length}
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      maxHeight: 260,
                      overflowY: 'auto',
                      border: '1px solid #e2e8f0',
                      borderRadius: 6,
                    }}
                  >
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, textAlign: 'left' }}>
                      <thead style={{ position: 'sticky', top: 0, background: '#0f172a', color: '#ffffff', zIndex: 1 }}>
                        <tr>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 44, textAlign: 'center' }}>NO</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 100 }}>TIPE</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 110 }}>MAPEL</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600 }}>PERTANYAAN</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 75, textAlign: 'center' }}>GAMBAR</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 80, textAlign: 'center' }}>KUNCI</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 55, textAlign: 'center' }}>BOBOT</th>
                          <th style={{ padding: '8px 10px', fontSize: 11, fontWeight: 600, width: 85, textAlign: 'center' }}>STATUS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {excelParsedSoal.map((item, idx) => (
                          <tr
                            key={idx}
                            style={{
                              borderBottom: '1px solid #f1f5f9',
                              background: item.isValid ? (idx % 2 === 0 ? '#ffffff' : '#f8fafc') : '#fef2f2',
                            }}
                          >
                            <td style={{ padding: '8px 10px', textAlign: 'center', color: '#64748b', fontWeight: 600 }}>
                              {idx + 1}
                            </td>
                            <td style={{ padding: '8px 10px', fontWeight: 600, color: '#334155' }}>
                              {item.tipe === 'pg' ? 'Pilihan Ganda' : item.tipe === 'benar_salah' ? 'Benar/Salah' : item.tipe === 'isian' ? 'Isian' : 'Uraian'}
                            </td>
                            <td style={{ padding: '8px 10px', color: '#475569' }}>
                              {item.mata_pelajaran || '-'}
                            </td>
                            <td style={{ padding: '8px 10px', color: '#0f172a' }}>
                              <div style={{ maxHeight: 36, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {item.pertanyaan}
                              </div>
                              {!item.isValid && (
                                <div style={{ fontSize: 10, color: '#b91c1c', marginTop: 2, fontWeight: 600 }}>
                                  Catatan: {item.errors.join(', ')}
                                </div>
                              )}
                            </td>
                            <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                              {item.gambar ? (
                                <span
                                  style={{
                                    fontSize: 10,
                                    fontWeight: 700,
                                    padding: '2px 6px',
                                    borderRadius: 4,
                                    background: '#eff6ff',
                                    color: '#1d4ed8',
                                    cursor: 'pointer',
                                    display: 'inline-block',
                                    border: '1px solid #bfdbfe',
                                  }}
                                  onClick={() => setLightboxImage(item.gambar)}
                                  title="Klik untuk melihat gambar"
                                >
                                  🖼️ Ada
                                </span>
                              ) : (
                                <span style={{ color: '#94a3b8' }}>-</span>
                              )}
                            </td>
                            <td style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700, color: '#0f172a' }}>
                              {item.tipe === 'pg' ? item.kunci_jawaban?.toUpperCase() || '-' : item.kunci_jawaban || '-'}
                            </td>
                            <td style={{ padding: '8px 10px', textAlign: 'center', color: '#64748b' }}>
                              {item.bobot}
                            </td>
                            <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                              {item.isValid ? (
                                <span
                                  style={{
                                    fontSize: 10,
                                    fontWeight: 700,
                                    padding: '2px 6px',
                                    borderRadius: 4,
                                    background: '#dcfce7',
                                    color: '#15803d',
                                    display: 'inline-block',
                                  }}
                                >
                                  VALID
                                </span>
                              ) : (
                                <span
                                  style={{
                                    fontSize: 10,
                                    fontWeight: 700,
                                    padding: '2px 6px',
                                    borderRadius: 4,
                                    background: '#fee2e2',
                                    color: '#b91c1c',
                                    display: 'inline-block',
                                  }}
                                >
                                  ERROR
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            {/* Footer Modal */}
            <div
              style={{
                padding: '14px 20px',
                borderTop: '1px solid #e2e8f0',
                background: '#ffffff',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 12,
              }}
            >
              <div style={{ fontSize: 12, color: '#64748b' }}>
                {excelParsedSoal.length > 0 ? (
                  <span>
                    Siap mengimpor{' '}
                    <strong style={{ color: '#0f172a' }}>
                      {excelParsedSoal.filter((s) => s.isValid).length} dari {excelParsedSoal.length}
                    </strong>{' '}
                    butir soal yang berstatus valid.
                  </span>
                ) : (
                  <span>Silakan pilih berkas Excel template untuk melihat pratinjau soal.</span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowImportModal(false)}
                  disabled={importProcessing}
                  style={{ borderRadius: 6, fontSize: 13, padding: '7px 14px' }}
                >
                  Batal
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleImportSubmit}
                  disabled={excelParsedSoal.filter((s) => s.isValid).length === 0 || importProcessing}
                  style={{
                    borderRadius: 6,
                    fontSize: 13,
                    padding: '7px 16px',
                    fontWeight: 600,
                    background: '#0a66c2',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {importProcessing ? (
                    <>
                      <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                      <span>
                        {importProgress
                          ? `Mengimpor ${importProgress.current}/${importProgress.total}...`
                          : 'Mengimpor...'}
                      </span>
                    </>
                  ) : (
                    <>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                      <span>
                        Import {excelParsedSoal.filter((s) => s.isValid).length > 0 ? `${excelParsedSoal.filter((s) => s.isValid).length} ` : ''}Soal Sekarang
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Upgrade WhatsApp Modal when Demo Limit Reached */}
      <UpgradeModal
        isOpen={showUpgradeModal}
        onClose={() => setShowUpgradeModal(false)}
        title="Batas Kuota Bank Soal"
        message={upgradeMsg}
      />

      {/* Modern Confirmation Dialog */}
      <ConfirmModal
        {...dialogState}
        onConfirm={handleConfirm}
        onClose={handleClose}
      />

      {/* Lightbox Modal for HD Image Viewing */}
      {lightboxImage && (
        <div className="soal-lightbox-overlay" onClick={() => setLightboxImage(null)}>
          <div className="soal-lightbox-content" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="soal-lightbox-close"
              onClick={() => setLightboxImage(null)}
              title="Tutup Pratinjau"
            >
              ✕
            </button>
            <img src={lightboxImage} alt="Pratinjau HD" className="soal-lightbox-img" />
            <div style={{ marginTop: 8, fontSize: 12, color: '#64748b', textAlign: 'center' }}>
              Pratinjau Gambar Butir Soal (HD) • Klik tanda silang atau luar gambar untuk menutup
            </div>
          </div>
        </div>
      )}

      {/* Modal Hapus Soal Sekaligus per Mata Pelajaran */}
      {showDeleteMapelModal && (
        <div
          className="modal-overlay"
          onClick={(e) => e.target === e.currentTarget && !deletingMapel && setShowDeleteMapelModal(false)}
        >
          <div className="modal" style={{ maxWidth: 460 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#b91c1c' }}>
                Hapus Soal Sekaligus per Mapel
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={deletingMapel}
                onClick={() => setShowDeleteMapelModal(false)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ padding: '18px 20px' }}>
              <p style={{ fontSize: 13, color: '#475569', margin: '0 0 14px', lineHeight: 1.5 }}>
                Pilih mata pelajaran yang seluruh butir soalnya ingin dihapus sekaligus. Soal yang sudah memiliki riwayat jawaban siswa pada ujian tetap aman dan tidak dihapus.
              </p>
              <div className="form-group" style={{ marginBottom: 14 }}>
                <label className="form-label" style={{ fontWeight: 600 }}>
                  Pilih Mata Pelajaran
                </label>
                <select
                  className="form-select"
                  value={deleteTargetMapel}
                  onChange={(e) => setDeleteTargetMapel(e.target.value)}
                  disabled={deletingMapel}
                >
                  {mapelOptions.map((m) => (
                    <option key={m} value={m}>
                      {m} ({mapelCounts[m] || 0} soal)
                    </option>
                  ))}
                </select>
              </div>
              {deleteTargetMapel && (
                <div
                  style={{
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    borderRadius: 8,
                    padding: '10px 12px',
                    fontSize: 12,
                    color: '#991b1b',
                  }}
                >
                  Akan menghapus hingga <strong>{mapelCounts[deleteTargetMapel] || 0} butir soal</strong> dari mata pelajaran{' '}
                  <strong>{deleteTargetMapel}</strong>.
                </div>
              )}
            </div>
            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={deletingMapel}
                onClick={() => setShowDeleteMapelModal(false)}
              >
                Batal
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={!deleteTargetMapel || deletingMapel}
                onClick={() => handleDeleteByMapel(deleteTargetMapel)}
              >
                {deletingMapel ? 'Menghapus...' : 'Hapus Semua Soal Mapel Ini'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Pop-up Notifikasi Pindah Filter Mata Pelajaran */}
      {switchPopup && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: 78,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 9998,
            background: '#0f172a',
            color: '#ffffff',
            padding: '10px 16px',
            borderRadius: 12,
            boxShadow: '0 12px 28px rgba(15, 23, 42, 0.28)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            maxWidth: '92vw',
            animation: 'fadeInUp 0.15s ease',
          }}
        >
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: '50%',
              background: '#0a66c2',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <div style={{ lineHeight: 1.35 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>
              {switchPopup.isAll
                ? 'Menampilkan Semua Mata Pelajaran'
                : `Pindah ke Mapel: ${switchPopup.mapel}`}
            </div>
            <div style={{ fontSize: 11, color: '#cbd5e1' }}>
              {switchPopup.tipeLabel ? `Tipe: ${switchPopup.tipeLabel} • ` : ''}
              Ditemukan <strong>{switchPopup.count}</strong> butir soal
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSwitchPopup(null)}
            aria-label="Tutup notifikasi"
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              cursor: 'pointer',
              padding: '2px 4px',
              marginLeft: 4,
              fontSize: 14,
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
