@echo off
setlocal enabledelayedexpansion

set output_file=%1
if "!output_file!"=="" set output_file=layout report.html

python -m jupyter nbconvert layout_efficiency_analysis.ipynb --no-input --to html --template-file "%~dp0report_template.html.j2" --output !output_file!