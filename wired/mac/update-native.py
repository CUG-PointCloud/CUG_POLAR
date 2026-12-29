from pathlib import Path
import json,hashlib,shutil
dist=Path(__file__).resolve().parents[2]/'dist'
web=dist/'Lichtblick/web'
config=web/'go2w.json'
data=json.loads(config.read_text())
for name in ['go2w-survey.foxe','Go2W.html']:
    shutil.copyfile(dist/name,web/name)
data['sha256']=hashlib.sha256((web/'go2w-survey.foxe').read_bytes()).hexdigest()
config.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
