// ซ่อนข้อมูลทดสอบ (QA/AUTOTEST/test) ออกจากหน้าสาธารณะ — เพิ่ม 2026-12-16 ก่อน pitching
// ข้อมูลยังอยู่ใน Firestore ครบ แค่ไม่แสดง ปิดได้โดยตั้ง window.LSH_SHOW_TEST_CONTENT = true
window.LSH_isTestContent = function(item){
  if(window.LSH_SHOW_TEST_CONTENT === true || !item) return false;
  // คอนเทนต์ตัวอย่างชุดแรกของชุมชนบ้านผาบ่องที่ยังไม่มีภาพ — สร้างชุดใหม่พร้อมภาพแทนแล้ว
  // (rules ไม่ให้แก้ imageUrl/ลบคอนเทนต์ที่เผยแพร่แล้ว จึงซ่อนชุดเดิมแทน)
  if(item.communityId === '0KlGuqI0ISWMW2A6RFnRoq8Nt1m1' && !item.imageUrl) return true;
  var re = /ทดสอบ|\btest\b|\bQA\b|AUTOTEST|RETEST|DEBUG/i;
  return [item.title, item.community, item.communityName].some(function(v){ return v && re.test(String(v)); });
};
