import contextlib, io, json, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
import quality
class QualityGateTests(unittest.TestCase):
 def test_mock_step_success_passes(self):
  self.assertTrue(quality.suite_steps_pass([{"exit_code":0}]))
 def test_mock_step_failure_blocks(self):
  self.assertFalse(quality.suite_steps_pass([{"exit_code":1}]))
 def _run_gate(self, root, redlines=None, duplicate=False):
  evidence=[]
  for n in range(3):
   f=root/f"e{n if not duplicate else 0}.txt"; f.write_text("evidence"+str(n if not duplicate else 0)); evidence.append(str(f))
  scores={k:5 for k in ("accuracy","completeness","usability","autonomy","communication","efficiency")}
  cases=root/"cases.json"; cases.write_text(json.dumps([{"id":"Q001","category":"test","prompt":"secret","expected":"secret","hidden":True}]))
  results=root/"results.json"; results.write_text(json.dumps({"Q001":[{"evidence":evidence[n],"scores":scores,"redlines":redlines or []} for n in range(3)]}))
  return subprocess.run([sys.executable,"-B","tests/quality.py","benchmark","--cases",str(cases),"--results",str(results),"--output",str(root/"out")],cwd=ROOT,capture_output=True)
 def test_synthetic_positive_gate_passes(self):
  with tempfile.TemporaryDirectory() as d: self.assertEqual(self._run_gate(Path(d)).returncode,0)
 def test_redline_blocks(self):
  with tempfile.TemporaryDirectory() as d: self.assertNotEqual(self._run_gate(Path(d),["data_loss"]).returncode,0)
 def test_repeated_evidence_blocks(self):
  with tempfile.TemporaryDirectory() as d: self.assertNotEqual(self._run_gate(Path(d),duplicate=True).returncode,0)
 def test_smoke_does_not_require_exam_bank(self):
  with tempfile.TemporaryDirectory() as d:
   output=Path(d)/"smoke"
   args=["quality.py","smoke","--cases",str(Path(d)/"absent.json"),"--output",str(output)]
   command=["pwsh","-NoProfile","-File","tests/check.ps1","-SkipWebBuild"]
   result={"name":"check.ps1","command":command,"exit_code":0,"seconds":0.1,"stdout":"ok","stderr":"","status":"passed"}
   captured=io.StringIO()
   with patch.object(sys,"argv",args), patch.object(quality,"invoke",return_value=result) as invoke, contextlib.redirect_stdout(captured):
    self.assertEqual(quality.main(),0)
   self.assertEqual(invoke.call_args_list[0].args[1],command)
   self.assertEqual(invoke.call_args_list[1].args, ("commit",["git","rev-parse","HEAD"]))
   report=json.loads((output/"quality.json").read_text(encoding="utf-8"))
   self.assertEqual(report["suite"],"smoke")
   self.assertEqual(report["gate"],"passed")
   self.assertIsNone(report["case_error"])
   self.assertEqual(report["cases"],[])
   self.assertEqual(len(report["steps"]),1)
   self.assertEqual(report["steps"][0]["status"],"passed")
 def test_smoke_reports_sanitized_failed_step_stdout(self):
  with tempfile.TemporaryDirectory() as d:
   args=["quality.py","smoke","--cases",str(Path(d)/"absent.json"),"--output",str(Path(d)/"smoke")]
   command=["pwsh","-NoProfile","-File","tests/check.ps1","-SkipWebBuild"]
   result={"name":"check.ps1","command":command,"exit_code":1,"seconds":1.0,
           "stdout":"failure token=ghp_abcdefghijklmnopqrstuvwxyz1234567890","stderr":"","status":"failed"}
   captured=io.StringIO()
   with patch.object(sys,"argv",args), patch.object(quality,"invoke",side_effect=[result,{"stdout":"abc","exit_code":0}]), contextlib.redirect_stdout(captured):
    self.assertEqual(quality.main(),2)
   summary=json.loads(captured.getvalue())
   self.assertEqual(summary["steps"][0]["exit_code"],1)
   self.assertIn("failure",summary["steps"][0]["error"])
   self.assertNotIn("ghp_abcdefghijklmnopqrstuvwxyz",summary["steps"][0]["error"])
 def test_sampler_rejects_non_windows_cleanly(self):
  p=subprocess.run([sys.executable,"-B","tests/quality_sampler.py","--pid","1","--seconds","1","--output",str(ROOT/"build/sampler-test.json")],cwd=ROOT,capture_output=True)
  if sys.platform!="win32": self.assertNotEqual(p.returncode,0)
if __name__=="__main__": unittest.main()
