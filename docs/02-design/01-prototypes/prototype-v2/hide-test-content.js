// ซ่อนข้อมูลทดสอบ (QA/AUTOTEST/test) ออกจากหน้าสาธารณะ — เพิ่ม 2026-12-16 ก่อน pitching
// ข้อมูลยังอยู่ใน Firestore ครบ แค่ไม่แสดง ปิดได้โดยตั้ง window.LSH_SHOW_TEST_CONTENT = true
window.LSH_isTestContent = function(item){
  if(window.LSH_SHOW_TEST_CONTENT === true || !item) return false;
  // คอนเทนต์ตัวอย่างชุดแรกของชุมชนบ้านผาบ่องที่ยังไม่มีภาพ — สร้างชุดใหม่พร้อมภาพแทนแล้ว
  // (rules ไม่ให้แก้ imageUrl/ลบคอนเทนต์ที่เผยแพร่แล้ว จึงซ่อนชุดเดิมแทน)
  if(item.communityId === '0KlGuqI0ISWMW2A6RFnRoq8Nt1m1' && !item.imageUrl) return true;
  // คำขอแก้ไขที่สร้างระหว่างทดสอบ e2e บน production วันที่ 2026-12-16 (อัลบั้มภาพกิจกรรมค่าย — rules ไม่ให้ลบคำขอ)
  if(item.id && ['2y1Z61h2rR8yttBUTzqo','43HmrxEzabDwH69NUXfM','Arf880Ffah3j9vfWWXSg','JQktY9q4b90ILRvDAjvT','XioaXvAYPxYdcrHn1vPH','oPMxYWW42QavXt1JlyJh'].indexOf(item.id) >= 0) return true;
  var re = /ทดสอบ|\btest\b|\bQA\b|AUTOTEST|RETEST|DEBUG|@lsh-nammon\.test/i;
  // ครอบคลุมทั้งผลงาน/คอนเทนต์ บัญชีผู้ใช้ (name/email) คำขอแก้ไข (contentTitle/requesterName) และรีวิว (text/touristName)
  return [item.title, item.community, item.communityName, item.name, item.email, item.requesterName,
          item.contentTitle, item.text, item.touristName, item.rejectionReason].some(function(v){ return v && re.test(String(v)); });
};
